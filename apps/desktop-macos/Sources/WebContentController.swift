import AppKit
import WebKit

/// 只接受指定来源的主页面请求。导出由本机窗口提供保存面板，不允许页面指定路径。
final class WebContentController: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    /// 允许留在应用内显示的来源。别的来源一律交给系统浏览器，或者直接拒绝。
    let base: URL
    /// 网页发来的通知请求（已经做过长度限制）。
    var onNotification: ((DesktopNotice) -> Void)?
    var onPermission: ((Bool, @escaping (String) -> Void) -> Void)?
    var onSaveTelemetry: ((Data, @escaping (Bool?) -> Void) -> Void)?
    var onSaveDiagnostics: ((Data, @escaping (Bool?) -> Void) -> Void)?
    /// 一次加载结束：成功或失败都会调用，且只调用第一次。
    var onLoad: ((Result<Void, Error>) -> Void)?
    var onPageReady: (() -> Void)?
    private(set) weak var webView: WKWebView?
    private var loadReported = false
    private let remoteOnly: Bool

    static let messageName = "marina"

    init(base: URL, remoteOnly: Bool = false) {
        self.base = base
        self.remoteOnly = remoteOnly
        super.init()
    }

    func makeWebView() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: WebContentController.messageName)
        // 让网页知道自己在桌面应用里（可以用这条通道发系统通知）。
        let script = WKUserScript(
            source: "window.__marinaDesktop = true; window.__marinaNotifications = 1;" +
                (remoteOnly ? "window.__marinaLocalDownloads = false;" : ""),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        configuration.userContentController.addUserScript(script)
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        webView = view
        return view
    }

    // ---- 来源限制 ----

    func isSameOrigin(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(),
              let baseScheme = base.scheme?.lowercased(), let baseHost = base.host?.lowercased() else {
            return false
        }
        let port = url.port ?? WebContentController.defaultPort(for: scheme)
        let basePort = base.port ?? WebContentController.defaultPort(for: baseScheme)
        return scheme == baseScheme && host == baseHost && port == basePort
    }

    private static func defaultPort(for scheme: String) -> Int {
        scheme == "https" ? 443 : 80
    }

    /// 允许交给系统处理的地址类型：网页与邮件。其余的自定义协议一律拒绝。
    private static let externalSchemes: Set<String> = ["http", "https", "mailto"]

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if isSameOrigin(url) {
            decisionHandler(.allow)
            return
        }
        if let scheme = url.scheme?.lowercased(), WebContentController.externalSchemes.contains(scheme) {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    /// 新窗口的请求（window.open、target=_blank）不在应用内再开一个网页视图。
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction) -> WKWebView? {
        if let url = navigationAction.request.url, let scheme = url.scheme?.lowercased(),
           WebContentController.externalSchemes.contains(scheme) {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    // ---- 加载结果 ----

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        report(.success(()))
        onPageReady?()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        report(.failure(error))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // 用户主动取消或被我们拒绝的导航不算加载失败。
        let code = (error as NSError).code
        if code == NSURLErrorCancelled || code == WebKitErrorFrameLoadInterruptedByPolicyChange {
            return
        }
        report(.failure(error))
    }

    private func report(_ result: Result<Void, Error>) {
        guard !loadReported else { return }
        loadReported = true
        onLoad?(result)
    }

    /// 路由作为参数传给网页，保留已有的查询参数与同源地址。
    func postNotificationClick(path: String) {
        guard let view = webView, let url = view.url, isSameOrigin(url) else { return }
        view.callAsyncJavaScript("""
            window.location.hash = path;
            window.dispatchEvent(new CustomEvent('marina:notification-click', {detail:{path}}));
            """, arguments: ["path": DesktopNotice.destination(path)], in: nil, in: .page, completionHandler: nil)
    }

    // 只接收原主机的顶层网页发来的消息。查询授权状态与申请授权是不同操作。
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.name == Self.messageName, message.frameInfo.isMainFrame,
              message.webView === webView, let source = message.frameInfo.request.url, isSameOrigin(source),
              let current = webView?.url, isSameOrigin(current),
              let body = message.body as? [String: Any], let type = body["type"] as? String else {
            replyHandler(nil, "无效的消息来源")
            return
        }
        switch type {
        case "diagnostics.save":
            // FR-OPS-04。只允许本机前台主页面发送固定结构的诊断记录。保存位置由用户在系统面板选择。
            guard !remoteOnly, let onSaveDiagnostics, webView?.window?.isKeyWindow == true,
                  body.count == 2, let text = body["json"] as? String, text.utf8.count <= 1_048_576,
                  let data = text.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  Set(object.keys) == ["generatedAt", "paths", "environment", "adapters", "discovery", "diagnostics", "usage"],
                  let time = object["generatedAt"] as? Int, time > 0,
                  let paths = object["paths"] as? String, paths == "redacted" || paths == "full",
                  let environment = object["environment"] as? [String: Any], environment["dataDir"] is String,
                  object["adapters"] is [[String: Any]],
                  ["discovery", "diagnostics", "usage"].allSatisfy({ object[$0] is NSNull || object[$0] is [String: Any] }) else {
                replyHandler(nil, "请在本机前台窗口导出诊断包")
                return
            }
            onSaveDiagnostics(data) { saved in
                if let saved { replyHandler(saved, nil) }
                else { replyHandler(nil, "无法保存诊断包") }
            }
        case "telemetry.save":
            guard !remoteOnly, let onSaveTelemetry, webView?.window?.isKeyWindow == true,
                  body.count == 2, let text = body["json"] as? String, text.utf8.count <= 4096,
                  let data = text.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  object["schemaVersion"] as? Int == 1,
                  Set(object.keys).isSubset(of: ["schemaVersion", "version", "operatingSystem",
                                                "usageCounts", "featureUsage", "crashReports"]) else {
                replyHandler(nil, "请在本机前台窗口导出使用数据")
                return
            }
            onSaveTelemetry(data) { saved in
                if let saved { replyHandler(saved, nil) }
                else { replyHandler(nil, "无法保存使用数据") }
            }
        case "notification.status", "notification.request":
            let request = type == "notification.request"
            guard let onPermission, !request || webView?.window?.isKeyWindow == true else {
                replyHandler(nil, "请在当前窗口中申请授权")
                return
            }
            onPermission(request) { state in replyHandler(state, nil) }
        case "notify":
            guard let notice = DesktopNotice(body), let onNotification else {
                replyHandler(nil, "无效的通知请求")
                return
            }
            onNotification(notice)
            replyHandler(true, nil)
        default:
            replyHandler(nil, "不支持的消息")
        }
    }
}
