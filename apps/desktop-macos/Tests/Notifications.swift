// 运行 sh apps/desktop-macos/Tests/run-notifications.sh
import AppKit
import WebKit

private func fail(_ message: String) -> Never {
    fputs("失败  " + message + "\n", stderr)
    exit(1)
}

private func expect(_ pass: Bool, _ message: String) {
    if !pass { fail(message) }
}

private func checkNotices() {
    for kind in ["approval", "question", "ready", "failed", "quota"] {
        let tag = "marina:" + kind
        let notice = DesktopNotice(["tag": tag, "title": "\n  \t", "body": 99])
        expect(notice?.tag == tag && notice?.silent == false, "有效类别 " + tag)
        expect(notice?.title == "Ruddan" && notice?.body == "" && notice?.path == "/notifications", "缺省内容")
    }
    expect(DesktopNotice([:]) == nil && DesktopNotice(["tag": "marina:other"]) == nil, "忽略未知类别")
    let emoji = "👩🏻‍💻"
    let notice = DesktopNotice(["tag": "marina:ready", "title": String(repeating: emoji, count: 85),
        "body": String(repeating: "测", count: 210), "silent": true])
    expect(notice?.title == String(repeating: emoji, count: 80), "标题按完整字符截断")
    expect(notice?.body == String(repeating: "测", count: 200) && notice?.silent == true, "正文截断与静默")
    print("通过  五类横幅、默认值、截断和静默标志")

    let prefix = "/threads/"
    let limit = prefix + String(repeating: "a", count: 1536 - prefix.utf8.count)
    for path in ["/notifications", "/inbox", "/inbox?item=req%26a%3Db", "/threads/t_1",
                 "/review/a%3Ab", "/review/%E7%94%B2", limit] {
        expect(DesktopNotice.destination(path) == path, "有效路径 " + path)
    }
    for path in ["//invalid", "https://invalid/", "/threads/", "/review/..", "/threads/%2E",
                 "/threads/id#other", "/review/id/path", "/inbox?item=x&y=z", "/inbox?item=%0A",
                 "/threads/%", "/threads/%FF", "/threads/a\n", "/inbox?item=", limit + "a"] {
        expect(DesktopNotice.destination(path) == "/notifications", "路径应回退至通知列表 " + path)
    }
    print("通过  站内路径、转义和异常地址回退")

    let group = String(repeating: "d", count: 32)
    let key = "marina:ready:" + group
    expect(DesktopNotice(["tag": key])?.tag == key, "同类通知按本机分组区分")
    expect(DesktopNotice(["tag": "marina:ready:host"]) == nil, "拒绝未声明的分组")
    for path in ["/review/t?env=env-B", "/threads/abc?env=env-B", "/inbox?item=q%26x&env=B",
                 "/inbox?env=env-B", "/notifications?source=" + group,
                 "/notifications?after=0&kind=ready&count=5&source=" + group,
                 "/notifications?after=0&kind=ready&count=5&offsets=1.2.4.5.6&source=" + group,
                 "/notifications?after=3&kind=question&count=1"] {
        expect(DesktopNotice.destination(path) == path, "允许按环境或本机分组打开 \(path)")
    }
    for path in ["/review/t?env=", "/threads/t?env=x&more=y", "/inbox?item=q&env=x&env=y",
                 "/inbox?item=q?env=x", "/notifications?after=0&kind=other&count=2",
                 "/notifications?after=0&kind=approval&count=0", "/notifications?source=A",
                 "/notifications?after=0&kind=ready&count=2&offsets=1.a"] {
        expect(DesktopNotice.destination(path) == "/notifications", "无效来源应回到通知列表")
    }
    print("通过  通知的环境定位与通用分组")
}

// 仅改变消息处理器读到的焦点状态，窗口始终隐藏，测试不抢占用户焦点。
private final class HiddenWindow: NSWindow {
    var simulateFocus = false
    override var isKeyWindow: Bool { simulateFocus }
}

@main @MainActor
private final class NotificationTests {
    private let base = URL(string: "http://127.0.0.1:47100/?fixture=1")!
    private let window = HiddenWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300),
                                      styleMask: .borderless, backing: .buffered, defer: true)
    private var permissions: [Bool] = []
    private var notices: [DesktopNotice] = []

    static func main() {
        checkNotices()
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { fail("等待 WebKit 消息超时") }
        DispatchQueue.main.async { NotificationTests().start() }
        app.run()
        fail("测试结束前 WebKit 事件循环意外退出")
    }

    private func start() {
        let controller = WebContentController(base: base)
        expect(controller.isSameOrigin(URL(string: "http://127.0.0.1:47100/#/inbox")!), "来源一致")
        for other in ["https://127.0.0.1:47100/", "http://127.0.0.1:47101/", "http://localhost:47100/"] {
            expect(!controller.isSameOrigin(URL(string: other)!), "来源应不同 " + other)
        }
        let view = controller.makeWebView()
        window.contentView = view
        controller.onPermission = { request, reply in
            self.permissions.append(request)
            reply(request ? "granted" : "default")
        }
        controller.onNotification = { self.notices.append($0) }
        controller.onLoad = { result in
            if case let .failure(error) = result { fail("本地测试页 " + error.localizedDescription) }
            Task {
                do {
                    try await self.roundTrip(controller, view)
                    expect(!self.window.isVisible, "测试窗口不应显示")
                    exit(0)
                } catch { fail("WebKit 执行错误 " + String(describing: error)) }
            }
        }
        // HTML 和脚本均在内存中。baseURL 仅用于模拟页面来源，不请求运行中的 Ruddan 服务。
        view.loadHTMLString("<!doctype html><title>Ruddan</title>", baseURL: base)
    }

    private func roundTrip(_ controller: WebContentController, _ view: WKWebView) async throws {
        func check(_ message: String, _ script: String) async throws {
            let value = try await view.callAsyncJavaScript("""
                const port = window.webkit.messageHandlers.marina;
                const send = data => port.postMessage(data);
                const rejected = data => send(data).then(() => false, () => true);
                \(script)
                """, contentWorld: .page)
            expect(value as? Bool == true, message)
        }
        try await check("查询权限与拒绝后台授权", """
            return window.__marinaDesktop && window.__marinaNotifications === 1 &&
              await send({type:'notification.status'}) === 'default' &&
              await rejected({type:'notification.request'});
            """)
        expect(permissions == [false], "查询不能请求授权，窗口在后台也不能请求授权")
        window.simulateFocus = true
        try await check("当前窗口请求模拟授权", "return await send({type:'notification.request'}) === 'granted';")
        window.simulateFocus = false
        expect(permissions == [false, true], "只有当前窗口可以请求授权")
        print("通过  隐藏 WebKit 窗口的权限查询与模拟授权")

        let sample = "{\"schemaVersion\":1,\"operatingSystem\":\"darwin\"}\n"
        guard let directory = ProcessInfo.processInfo.environment["MARINA_TEST_EXPORT_DIR"] else { fail("需要独占的临时目录") }
        let target = URL(fileURLWithPath: directory, isDirectory: true).appendingPathComponent("ruddan-telemetry.json")
        expect(!FileManager.default.fileExists(atPath: target.path), "模拟导出不能覆盖已有文件")
        var requests = 0
        controller.onSaveTelemetry = { data, reply in
            requests += 1
            if requests == 2 { reply(false); return }
            if requests == 3 { reply(nil); return }
            do { try data.write(to: target, options: .atomic); reply(true) }
            catch { fail("无法写入临时目录") }
        }
        try await check("后台不能弹出保存面板", #"""
            window.usageFile = {type:'telemetry.save',json:'{"schemaVersion":1,"operatingSystem":"darwin"}\n'};
            return await rejected(window.usageFile);
            """#)
        window.simulateFocus = true
        try await check("拒绝页面指定路径和无效使用数据", """
            const data = window.usageFile;
            const frame = document.createElement('iframe');
            document.body.appendChild(frame);
            try {
              const other = frame.contentWindow.webkit.messageHandlers.marina;
              return await other.postMessage(data).then(() => false, () => true) &&
                await rejected({...data,path:'arbitrary.json'}) &&
                await rejected({...data,json:'x'.repeat(4097)}) &&
                await rejected({...data,json:'{'}) &&
                await rejected({...data,json:JSON.stringify({schemaVersion:1,path:'other'})});
            } finally { frame.remove(); }
            """)
        expect(requests == 0, "无效请求不能调起保存")
        try await check("保存、取消和失败应区别处理", """
            return await send(window.usageFile) === true && await send(window.usageFile) === false &&
              await rejected(window.usageFile);
            """)
        let written = try Data(contentsOf: target)
        expect(requests == 3 && written == Data(sample.utf8), "导出 JSON 必须与预览逐字相同")
        controller.onSaveTelemetry = nil
        try await check("远程模式没有保存接口", "return await rejected(window.usageFile);")
        window.simulateFocus = false
        print("通过  本机使用数据只由前台主页面请求，临时 JSON 写入、取消和失败均符合预期")

        var diagnosticRequests = 0
        controller.onSaveDiagnostics = { data, reply in
            diagnosticRequests += 1
            reply(true)
        }
        try await check("后台不能请求保存诊断包", """
            window.diagnostic = {generatedAt: 7, paths: 'redacted', environment: {dataDir: '…/db'},
              adapters: [], discovery: null, diagnostics: null, usage: null};
            window.diagnosticFile = {type:'diagnostics.save', json:JSON.stringify(window.diagnostic)};
            return await rejected(window.diagnosticFile);
            """)
        window.simulateFocus = true
        try await check("诊断包只接受顶层页面的固定字段，不允许指定文件名", """
            const data = window.diagnosticFile;
            const frame = document.createElement('iframe');
            document.body.appendChild(frame);
            try {
              const child = frame.contentWindow.webkit.messageHandlers.marina;
              return await child.postMessage(data).then(() => false, () => true) &&
                await rejected({...data, filename: 'other.json'}) &&
                await rejected({...data, json: '{'}) &&
                await rejected({...data, json: window.usageFile.json}) &&
                await rejected({...data, json: JSON.stringify({...window.diagnostic, extra: true})}) &&
                await rejected({...data, json: JSON.stringify({...window.diagnostic, paths: 'other'})}) &&
                await rejected({...data, json: JSON.stringify({...window.diagnostic, environment: {dataDir:'x'.repeat(1048576)}})});
            } finally { frame.remove(); }
            """)
        expect(diagnosticRequests == 0, "无效的诊断请求不得进入面板")
        try await check("本机诊断消息到达专用的面板", "return await send(window.diagnosticFile) === true;")
        expect(diagnosticRequests == 1 && requests == 3, "两类保存请求应独立计数")
        controller.onSaveDiagnostics = nil
        try await check("没有保存面板时应报告失败", "return await rejected(window.diagnosticFile);")
        window.simulateFocus = false
        print("通过  诊断包拒绝后台、子页、指定文件名、未知字段和超限请求")

        try await check("子页面不能查询通知权限", """
            const frame = document.createElement('iframe');
            document.body.appendChild(frame);
            try {
              const foreignPort = frame.contentWindow.webkit.messageHandlers.marina;
              return await foreignPort.postMessage({ type:'notification.status' }).then(() => false, () => true);
            } finally {
              frame.remove();
            }
            """)
        expect(permissions == [false, true], "子页面不应调用权限回调")
        print("通过  拒绝子页面的通知权限消息")

        try await check("收发通知消息", #"""
            if (!await rejected({type:'other'}) || !await rejected({type:'notify', tag:'other'})) return false;
            window.addEventListener('marina:notification-click', e => window.clicked = e.detail.path);
            return await send({type:'notify', title:'  审批\n提醒 ', body:'点开\t查看',
              tag:'marina:approval', path:'/inbox?item=a%26b', silent:true});
            """#)
        guard notices.count == 1, let notice = notices.first else { fail("仅合法横幅可以进入回调") }
        expect(notice.title == "审批 提醒" && notice.body == "点开 查看" && notice.silent, "去掉换行和制表符")
        expect(permissions == [false, true], "通知消息不能触发申请权限")
        print("通过  JavaScript 发出横幅，Swift 验证内容并返回确认")

        controller.postNotificationClick(path: notice.path)
        try await check("点击待办", """
            return location.hash === '#/inbox?item=a%26b' && window.clicked === '/inbox?item=a%26b' &&
              location.search === '?fixture=1';
            """)
        controller.postNotificationClick(path: "/inbox?item=a&external=1")
        try await check("异常跳转只打开列表", """
            return location.hash === '#/notifications' && window.clicked === '/notifications' &&
              location.search === '?fixture=1';
            """)
        print("通过  Swift 点击回传改变站内路由并派发事件")
        try await check("跨环境的合并提醒", """
            const source = 'a'.repeat(32);
            window.batch = '/notifications?after=3&kind=ready&count=5&offsets=1.2.4.5.6&source=' + source;
            return await send({type:'notify', title:'Ruddan', body:'5 条就绪',
              tag:'marina:ready:' + source, path:window.batch, silent:true});
            """)
        guard notices.count == 2, let batch = notices.last else { fail("须保留合并提醒") }
        controller.postNotificationClick(path: batch.path)
        try await check("点开合并提醒", """
            return location.hash === '#' + window.batch && window.clicked === window.batch &&
              location.search === '?fixture=1';
            """)
        print("通过  跨环境合并提醒往返保留分组号与队列位置")
    }
}
