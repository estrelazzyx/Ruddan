import AppKit
import WebKit

private final class Invisible: NSWindow {
    override var isKeyWindow: Bool { true }
}

private func fail(_ message: String) -> Never {
    fputs("失败  " + message + "\n", stderr)
    exit(1)
}

@main @MainActor
private final class UsageDataTests {
    private let window = Invisible(contentRect: NSRect(x: 0, y: 0, width: 560, height: 820),
                                   styleMask: .borderless, backing: .buffered, defer: true)
    private var output: URL { URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true).appendingPathComponent("ruddan-telemetry.json") }
    private var count = 0
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        DispatchQueue.main.asyncAfter(deadline: .now() + 40) { fail("WebKit 整体验收超时") }
        DispatchQueue.main.async { UsageDataTests().start() }
        app.run()
    }
    private func start() {
        guard CommandLine.arguments.count == 3, let url = URL(string: CommandLine.arguments[1]), url.scheme == "http",
              url.host == "127.0.0.1", url.port != nil else { fail("仅使用临时主机") }
        guard !FileManager.default.fileExists(atPath: output.path) else { fail("需要独占的空目录") }
        let controller = WebContentController(base: url)
        let view = controller.makeWebView()
        window.contentView = view
        controller.onPermission = { _, reply in reply("denied") }
        controller.onSaveTelemetry = { data, reply in
            self.count += 1
            do { try data.write(to: self.output, options: .atomic); reply(true) }
            catch { fail("写入用例独占目录失败") }
        }
        controller.onLoad = { result in
            if case .failure = result { fail("主机页面加载失败") }
            Task {
                do {
                    try await self.verify(view)
                    try await self.verifyDiagnostics(view, controller)
                    exit(0)
                }
                catch { fail("页面操作异常 " + String(describing: error)) }
            }
        }
        view.load(URLRequest(url: url))
    }
    private func verify(_ view: WKWebView) async throws {
        func wait(_ label: String, _ script: String) async throws {
            let end = Date().addingTimeInterval(10)
            repeat {
                let value = try await view.callAsyncJavaScript("""
                    const group = document.querySelector('#panel-privacy:not([hidden]) .m-telemetry');
                    if (!group) document.querySelector('[data-dest=privacy]')?.click();
                    if (!group) return false;
                    const toggles = [...group.querySelectorAll('[role=switch]')];
                    const version = group.querySelector('[data-item="version"] [role=switch]:enabled');
                    const exportFile = group.querySelector('.m-telemetry__actions button:last-child:enabled');
                    const preview = group.querySelector('pre')?.textContent;
                    \(script)
                    """, contentWorld: .page)
                if value as? Bool == true { print("通过  " + label); return }
                try await Task.sleep(nanoseconds: 50_000_000)
            } while Date() < end
            fail(label + "超时")
        }
        try await wait("正式设置页初次显示五个关闭的开关", """
            if (!version || toggles.length !== 5 || !toggles.every(b => b.getAttribute('aria-checked') === 'false')) return false;
            version.click(); return true;
            """)
        try await wait("本机只开启版本后点击导出", """
            if (!exportFile || version?.getAttribute('aria-checked') !== 'true') return false;
            exportFile.click(); return true;
            """)
        try await wait("页面收到原生保存结果并展示当前数据", """
            return Boolean(preview && exportFile && !group.querySelector('[role=alert]') && JSON.parse(preview).version === '0.2.3');
            """)
        let source = try await view.evaluateJavaScript("document.querySelector('.m-telemetry pre').textContent")
        guard !window.isVisible else { fail("测试窗口应始终隐藏") }
        guard count == 1 else { fail("保存请求次数异常，收到 \(count) 次") }
        let file = try Data(contentsOf: output)
        let json = try JSONSerialization.jsonObject(with: file) as? [String: Any]
        guard let source = source as? String, file == Data(source.utf8) else { fail("临时文件与预览字节不一致") }
        guard json?.count == 2, json?["schemaVersion"] as? Int == 1,
              json?["version"] as? String == "0.2.3" else { fail("导出字段与单项选择不符") }
        print("通过  隐藏 WebKit 收到一次保存请求，JSON 与页面逐字一致，只有格式版本和程序版本")
        try await wait("关闭版本", "if (!version) return false; version.click(); return true;")
        try await wait("撤销即清除预览", "return version?.getAttribute('aria-checked') === 'false' && !preview;")
    }

    // DP-12、FR-OPS-04。替代文件面板并保留生产消息通道，检查保存结果是否准确返回给网页。
    private func verifyDiagnostics(_ view: WKWebView, _ controller: WebContentController) async throws {
        let directory = output.deletingLastPathComponent()
        let redacted = directory.appendingPathComponent("diagnostics-redacted.json")
        let quick = directory.appendingPathComponent("diagnostics-quick.json")
        let full = directory.appendingPathComponent("diagnostics-full.json")
        var requests = 0
        controller.onSaveDiagnostics = { data, reply in
            requests += 1
            if requests == 2 { reply(false); return }
            if requests == 3 { reply(nil); return }
            let target: URL
            switch requests {
            case 1: target = redacted
            case 4: target = quick
            case 5: target = full
            default: fail("诊断请求重复")
            }
            do {
                try data.write(to: target, options: .withoutOverwriting)
                reply(true)
            } catch { fail("诊断测试文件写入失败") }
        }
        func wait(_ label: String, _ script: String) async throws {
            let end = Date().addingTimeInterval(10)
            repeat {
                let ok = try await view.callAsyncJavaScript("""
                    const head = document.querySelector('.m-diag .m-page-head button:enabled');
                    const footer = document.querySelector('.m-diag__check + button:enabled');
                    const check = document.querySelector('.m-diag__check input:enabled');
                    const last = document.querySelector('.m-toast-viewport .m-toast:last-child');
                    if (!head || !check || !footer) return false;
                    \(script)
                    """, contentWorld: .page)
                if ok as? Bool == true { print("通过  " + label); return }
                try await Task.sleep(nanoseconds: 50_000_000)
            } while Date() < end
            fail(label + "超时，实际保存请求 \(requests) 次")
        }
        _ = try await view.evaluateJavaScript("window.location.hash='/diagnostics?panel=export'")
        try await wait("正式诊断页默认未勾选完整路径", "if (check.checked) return false; head.click(); return true;")
        try await wait("系统确认保存后才报告成功", """
            if (!last?.matches('.m-toast--success')) return false;
            check.click(); return true;
            """)
        guard requests >= 1, FileManager.default.fileExists(atPath: redacted.path) else {
            fail("网页提示成功，保存请求却未到达本机窗口")
        }
        let original = try Data(contentsOf: redacted)
        try await wait("先启用完整路径再取消保存", "if (!check.checked) return false; footer.click(); return true;")
        try await wait("取消保存后仍保留选择", """
            if (!last?.matches('.m-toast--info') || !/取消|cancel/i.test(last.textContent)) return false;
            if (!check.checked) return false;
            footer.click(); return true;
            """)
        try await wait("保存失败后仍可保留选择并使用顶部快捷导出", """
            if (!last?.matches('.m-toast--danger') || !check.checked) return false;
            head.click(); return true;
            """)
        try await wait("快捷导出成功后仍保留下方选择", "return last?.matches('.m-toast--success') && check.checked;")
        let quickData = try Data(contentsOf: quick)
        guard let shortcut = try JSONSerialization.jsonObject(with: quickData) as? [String: Any],
              shortcut["paths"] as? String == "redacted",
              (shortcut["environment"] as? [String: Any])?["dataDir"] as? String == "…/db"
        else { fail("快捷诊断不应沿用下方的完整路径选项") }
        try await wait("明确勾选后用下方按钮导出", "if (!check.checked) return false; footer.click(); return true;")
        try await wait("完整路径保存成功后复位", "return last?.matches('.m-toast--success') && !check.checked;")
        guard requests == 5, count == 1, !window.isVisible,
              try Data(contentsOf: redacted) == original,
              let first = try JSONSerialization.jsonObject(with: original) as? [String: Any],
              first["paths"] as? String == "redacted",
              (first["environment"] as? [String: Any])?["dataDir"] as? String == "…/db",
              let second = try JSONSerialization.jsonObject(with: Data(contentsOf: full)) as? [String: Any],
              second["paths"] as? String == "full",
              let path = (second["environment"] as? [String: Any])?["dataDir"] as? String,
              path.hasPrefix("/"), path.hasSuffix("/db"),
              !String(decoding: original, as: UTF8.self).contains(path),
              !String(decoding: quickData, as: UTF8.self).contains(path)
        else { fail("保存次数、文件内容或默认路径脱敏不符合预期") }
        print("通过  三份诊断 JSON，快捷导出始终脱敏，只有明确勾选后由下方按钮导出才包含完整路径")
    }
}
