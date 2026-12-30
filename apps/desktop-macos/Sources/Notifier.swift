import AppKit
import UserNotifications

/// 仅在设置页的授权操作中申请许可。后台事件本身不能触发授权弹窗。
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    var onClick: ((String) -> Void)?
    // 重新启动时可能已连接到另一台主机，旧横幅只打开通知记录。
    private let instance = UUID().uuidString

    func configure() {
        UNUserNotificationCenter.current().delegate = self
    }

    func permission(request: Bool, completion: @escaping (String) -> Void) {
        let center = UNUserNotificationCenter.current()
        func finish(_ state: String) {
            DispatchQueue.main.async { completion(state) }
        }
        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                finish("granted")
            case .notDetermined where request:
                center.requestAuthorization(options: [.alert, .sound]) { granted, error in
                    finish(error == nil ? (granted ? "granted" : "denied") : "default")
                }
            case .notDetermined:
                finish("default")
            default:
                finish("denied")
            }
        }
    }

    func notify(_ notice: DesktopNotice) {
        permission(request: false) { [weak self] state in
            guard let self, state == "granted" else { return }
            let content = UNMutableNotificationContent()
            content.title = notice.title
            content.body = notice.body
            if !notice.silent { content.sound = .default }
            content.userInfo = ["path": notice.path, "instance": self.instance]
            let request = UNNotificationRequest(identifier: notice.tag, content: content, trigger: nil)
            UNUserNotificationCenter.current().add(request)
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        defer { completionHandler() }
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        let info = response.notification.request.content.userInfo
        let path = info["instance"] as? String == instance ? DesktopNotice.destination(info["path"]) : "/notifications"
        DispatchQueue.main.async { [weak self] in self?.onClick?(path) }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list])
    }
}
