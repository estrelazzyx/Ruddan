import AppKit
import UniformTypeIdentifiers

/// 应用生命周期：建窗口、起服务端、装菜单、自检。
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let options: Options
    private let server = ServerController()
    private let notifier = Notifier()
    private var window: NSWindow?
    private var content: WebContentController?
    private var pendingNotification: String?

    init(options: Options) {
        self.options = options
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        if options.selftestSeconds == nil { notifier.configure() }
        notifier.onClick = { [weak self] path in
            guard let self else { return }
            self.show()
            guard let content = self.content, content.webView?.isLoading == false else {
                self.pendingNotification = path
                return
            }
            content.postNotificationClick(path: path)
        }
        makeWindow()

        if let base = options.url {
            // 仅远程模式：不在本机启动服务端。
            load(base)
        } else {
            server.start { [weak self] result in
                switch result {
                case .success(let url):
                    self?.load(url)
                case .failure(let error):
                    if self?.options.selftestSeconds != nil {
                        self?.finishSelftest(passed: false, detail: "服务端没有启动：\(error.localizedDescription)")
                    } else {
                        self?.showError(error)
                    }
                }
            }
        }

        if let seconds = options.selftestSeconds {
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(seconds * 1000)) { [weak self] in
                self?.finishSelftest(passed: false, detail: "\(seconds) 秒内没有完成")
            }
        }
    }

    /// 关掉最后一个窗口就退出应用。服务端是启动器起的，不受影响。
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    // ---- 窗口与网页 ----

    private func makeWindow() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1100, height: 760),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Ruddan"
        window.minSize = NSSize(width: 380, height: 480)
        window.isReleasedWhenClosed = false
        window.center()
        // 上次关闭时的位置和大小会被恢复。
        window.setFrameAutosaveName("MainWindow")
        self.window = window
    }

    private func saveJSON(_ data: Data, name: String, reply: @escaping (Bool?) -> Void) {
        guard let window, window.isKeyWindow, window.attachedSheet == nil else { reply(nil); return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.allowedContentTypes = [.json]
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let target = panel.url else { reply(false); return }
            do {
                try data.write(to: target, options: .atomic)
                reply(true)
            } catch { reply(nil) }
        }
    }

    private func load(_ base: URL) {
        let controller = WebContentController(base: base, remoteOnly: options.url != nil)
        if options.url == nil && options.selftestSeconds == nil {
            controller.onSaveTelemetry = { [weak self] data, reply in
                guard let self else { reply(nil); return }
                self.saveJSON(data, name: "ruddan-telemetry.json", reply: reply)
            }
            controller.onSaveDiagnostics = { [weak self] data, reply in
                guard let self else { reply(nil); return }
                let formatter = DateFormatter()
                formatter.locale = Locale(identifier: "en_US_POSIX")
                formatter.dateFormat = "yyyy-MM-dd"
                self.saveJSON(data, name: "ruddan-diagnostics-\(formatter.string(from: Date())).json", reply: reply)
            }
        }
        controller.onNotification = { [weak self] notice in
            guard let self, self.options.selftestSeconds == nil else { return }
            self.notifier.notify(notice)
        }
        controller.onPermission = { [weak self] request, reply in
            guard let self, self.options.selftestSeconds == nil else { reply("default"); return }
            self.notifier.permission(request: request, completion: reply)
        }
        controller.onPageReady = { [weak self] in
            guard let self, let path = self.pendingNotification else { return }
            self.pendingNotification = nil
            self.content?.postNotificationClick(path: path)
        }
        controller.onLoad = { [weak self] result in
            guard self?.options.selftestSeconds != nil else { return }
            switch result {
            case .success:
                self?.finishSelftest(passed: true, detail: "界面已加载：\(base.absoluteString)")
            case .failure(let error):
                self?.finishSelftest(passed: false, detail: "界面加载失败：\(error.localizedDescription)")
            }
        }
        content = controller
        let webView = controller.makeWebView()
        window?.contentView = webView
        window?.title = "Ruddan"
        if options.selftestSeconds == nil { show() }
        webView.load(URLRequest(url: base))
    }

    private func show() {
        guard let window else { return }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func showError(_ error: Error) {
        let alert = NSAlert(error: error)
        alert.alertStyle = .critical
        alert.runModal()
    }

    // ---- 自检 ----

    private var selftestFinished = false

    /// 把自检结果打印到标准输出后退出。通过的标准：服务端已启动，并且界面加载完成。
    private func finishSelftest(passed: Bool, detail: String) {
        guard !selftestFinished else { return }
        selftestFinished = true
        print("selftest \(passed ? "通过" : "失败")：\(detail)")
        print(options.url == nil
            ? "自检检查本机启动器和 Web 界面加载。"
            : "自检检查指定地址的界面加载，未调用本机启动器。")
        fflush(stdout)
        exit(passed ? 0 : 1)
    }

    // ---- 菜单 ----

    private func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "关于 Ruddan", action: #selector(showAbout), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 Ruddan", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出 Ruddan", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        // 标准的编辑菜单：有了它，剪切、复制、粘贴的快捷键才可用。
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        main.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        viewMenu.addItem(withTitle: "重新加载", action: #selector(reload), keyEquivalent: "r")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "放大", action: #selector(zoomIn), keyEquivalent: "+")
        viewMenu.addItem(withTitle: "缩小", action: #selector(zoomOut), keyEquivalent: "-")
        viewMenu.addItem(withTitle: "实际大小", action: #selector(zoomReset), keyEquivalent: "0")
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "在浏览器中打开", action: #selector(openInBrowser), keyEquivalent: "")
        viewItem.submenu = viewMenu
        main.addItem(viewItem)

        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.zoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windowMenu
        main.addItem(windowItem)

        NSApp.mainMenu = main
    }

    @objc private func showAbout() {
        let alert = NSAlert()
        alert.messageText = "Ruddan"
        alert.informativeText = "编码智能体控制台的桌面应用。\n\n服务端由安装器的启动器在后台运行；"
            + "退出这个应用不会停止正在工作的智能体（在终端执行 ruddan stop 才会）。"
        alert.addButton(withTitle: "好")
        alert.runModal()
    }

    @objc private func reload() {
        content?.webView?.reload()
    }

    @objc private func zoomIn() {
        content?.webView?.pageZoom += 0.1
    }

    @objc private func zoomOut() {
        content?.webView?.pageZoom -= 0.1
    }

    @objc private func zoomReset() {
        content?.webView?.pageZoom = 1
    }

    @objc private func openInBrowser() {
        if let url = content?.base { NSWorkspace.shared.open(url) }
    }
}
