import AppKit
import WebKit

// Tauri 只在由内置启动器打开的本机窗口挂接这一个通道。文件导出、
// 外部链接和远程连接仍使用各自的处理器，页面没有新增 Tauri 命令。
protocol AlertDelivery: AnyObject {
    var onClick: ((String) -> Void)? { get set }
    func configure()
    func permission(request: Bool, completion: @escaping (String) -> Void)
    func notify(_ notice: DesktopNotice)
}

extension Notifier: AlertDelivery {}

private let channel = "ruddanNotificationsV1"
private var host: LocalAlerts?

@_cdecl("ruddan_prepare_alerts")
public func prepareAlerts() {
    guard Thread.isMainThread, host == nil else { return }
    #if RUDDAN_NATIVE_SMOKE
    if let root = ProcessInfo.processInfo.environment["MARINA_DESKTOP_TEST_DIR"],
       FileManager.default.fileExists(atPath: root + "/fixture") {
        host = LocalAlerts(RecordingDelivery())
        return
    }
    #endif
    // UNUserNotificationCenter 需要真正的应用包。裸 cargo 进程保留网页通知。
    guard Bundle.main.bundleURL.pathExtension == "app",
          Bundle.main.bundleIdentifier == "dev.marina.desktop" else { return }
    host = LocalAlerts(Notifier())
}

@_cdecl("ruddan_attach_alerts")
public func attachAlerts(_ pointer: UnsafeRawPointer?, _ port: UInt16) {
    guard Thread.isMainThread, let pointer, port != 0 else { return }
    let view = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
    host?.attach(view, port: Int(port))
}

final class LocalAlerts: NSObject, WKScriptMessageHandlerWithReply {
    private let delivery: AlertDelivery
    private weak var view: WKWebView?
    private var port = 0
    private var loading: NSKeyValueObservation?
    private var pending: String?
    private var requesting = false

    init(_ delivery: AlertDelivery) {
        self.delivery = delivery
        super.init()
        delivery.onClick = { [weak self] path in
            guard let self else { return }
            self.pending = self.view == nil ? "/notifications" : DesktopNotice.destination(path)
            self.openPending()
        }
        delivery.configure()
    }

    func attach(_ next: WKWebView, port: Int) {
        guard next !== view else { return }
        view?.configuration.userContentController.removeScriptMessageHandler(forName: channel, contentWorld: .page)
        loading?.invalidate()
        if pending != nil { pending = "/notifications" }
        self.port = port
        view = next
        next.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: channel)
        loading = next.observe(\.isLoading, options: [.new]) { [weak self] _, change in
            if change.newValue == false { self?.openPending() }
        }
        openPending()
    }

    // 与内置服务地址严格匹配。嵌入的预览页和同一端口上的文件路由不能代表主界面。
    private func trusted(_ address: URL?) -> Bool {
        guard let url = address else { return false }
        return url.scheme == "http" && url.host == "127.0.0.1" && url.port == port &&
            url.user == nil && url.password == nil && (url.path == "/" || url.path == "/index.html")
    }

    private func openPending() {
        guard let path = pending, let view, !view.isLoading, trusted(view.url), let window = view.window else { return }
        pending = nil
        if delivery is Notifier {
            if window.isMiniaturized { window.deminiaturize(nil) }
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        }
        view.callAsyncJavaScript("""
            window.location.hash = path;
            window.dispatchEvent(new CustomEvent('marina:notification-click', {detail:{path}}));
            """, arguments: ["path": path], in: nil, in: .page, completionHandler: nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping (Any?, String?) -> Void) {
        let source = message.frameInfo.securityOrigin
        guard message.name == channel, message.frameInfo.isMainFrame, let view, view === message.webView,
              source.protocol == "http", source.host == "127.0.0.1", source.port == port,
              trusted(message.frameInfo.request.url), trusted(view.url), let window = view.window,
              let body = message.body as? [String: Any], let type = body["type"] as? String else {
            reply(nil, "untrusted-source")
            return
        }
        switch type {
        case "notification.status" where body.count == 1:
            delivery.permission(request: false) { reply($0, nil) }
        case "notification.request" where body.count == 1:
            guard !requesting, window.isKeyWindow, NSApp.isActive else {
                reply(nil, "inactive-window")
                return
            }
            requesting = true
            // 在隔离的脚本环境核实近期用户操作。后台同步只可查询现有许可。
            view.callAsyncJavaScript("return navigator.userActivation?.isActive === true",
                                     arguments: [:], in: nil, in: .defaultClient) { [weak self, weak view] result in
                guard let self else { reply(nil, "closed"); return }
                guard case .success(let value) = result, value as? Bool == true,
                      let view, view === self.view, self.trusted(view.url),
                      view.window?.isKeyWindow == true, NSApp.isActive else {
                    self.requesting = false
                    reply(nil, "user-action-required")
                    return
                }
                self.delivery.permission(request: true) { [weak self] state in
                    self?.requesting = false
                    reply(state, nil)
                }
            }
        case "notify":
            guard !window.isKeyWindow || !NSApp.isActive,
                  body.count == 6, let title = body["title"] as? String, title.utf8.count <= 4096,
                  let text = body["body"] as? String, text.utf8.count <= 8192,
                  body["silent"] is Bool, body["path"] is String, let notice = DesktopNotice(body)
            else { reply(nil, "invalid-notice"); return }
            delivery.notify(notice)
            reply(true, nil)
        default:
            reply(nil, "unsupported-message")
        }
    }
}
