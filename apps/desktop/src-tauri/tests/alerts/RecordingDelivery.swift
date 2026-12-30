import Foundation

// 仅 native-smoke 的临时目录使用。测试中没有系统授权框、通知中心访问或窗口置前。
final class RecordingDelivery: AlertDelivery {
    var onClick: ((String) -> Void)?
    func configure() {}
    func permission(request: Bool, completion: @escaping (String) -> Void) {
        precondition(!request, "hidden test should never request permission")
        completion("granted")
    }
    func notify(_ notice: DesktopNotice) {
        if notice.tag == "marina:question" {
            precondition(notice.silent && notice.title == "Ruddan alerts" && notice.body == "Review")
        }
        DispatchQueue.main.async { [weak self] in self?.onClick?(notice.path) }
    }
}
