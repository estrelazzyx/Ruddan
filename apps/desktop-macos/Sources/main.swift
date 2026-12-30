// Ruddan 的 macOS 原生桌面壳：程序入口。
//
// 只做三件事：经安装器的启动器让本机服务端跑起来、把 Web 界面装进窗口、把网页发出的通知请求
// 交给系统。不自己管服务端进程，也不读任何会话内容。
import AppKit

struct Options {
    /// 指定界面地址。给了它就是“仅远程”模式，不在本机启动服务端（FR-RMT-14）。
    var url: URL?
    /// 自检：启动、加载，把结果打印到标准输出后退出，不弹窗。
    var selftestSeconds: Int?

    static func parse(_ arguments: [String]) -> Options {
        var options = Options()
        var index = 1
        while index < arguments.count {
            switch arguments[index] {
            case "--url" where index + 1 < arguments.count:
                index += 1
                if let url = URL(string: arguments[index]), let scheme = url.scheme?.lowercased(),
                   scheme == "http" || scheme == "https" {
                    options.url = url
                }
            case "--selftest":
                // 可以带一个秒数（1 到 120），不带就按 20 秒。
                if index + 1 < arguments.count, let seconds = Int(arguments[index + 1]), seconds > 0, seconds <= 120 {
                    options.selftestSeconds = seconds
                    index += 1
                } else {
                    options.selftestSeconds = 20
                }
            default:
                break
            }
            index += 1
        }
        return options
    }
}

let startupOptions = Options.parse(CommandLine.arguments)
let application = NSApplication.shared
// 自检时不显示程序坞图标、不把窗口放到最前面，避免打扰正在用电脑的人。
application.setActivationPolicy(startupOptions.selftestSeconds == nil ? .regular : .accessory)
let appDelegate = AppDelegate(options: startupOptions)
application.delegate = appDelegate
application.run()
