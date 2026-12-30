import Foundation

/// 让本机的服务端跑起来，并给出界面地址。
///
/// 一律经由安装器的启动器（`ruddan start`），不自己管服务端进程：关掉窗口或退出应用，
/// 服务端照常运行（FR-ENV-01）；后台服务也总是从这条稳定的路径启动（FR-ENV-11）。
final class ServerController {
    enum StartError: LocalizedError {
        case launcherMissing(String)
        case failed(String)
        case timedOut

        var errorDescription: String? {
            switch self {
            case .launcherMissing(let path):
                return "找不到启动器 \(path)。请先安装 Ruddan（一条命令安装，见 install/README.md），"
                    + "或者用 --url <地址> 连接一个已经在运行的服务端。"
            case .failed(let output):
                return "服务端没有启动成功。\n\n\(output)"
            case .timedOut:
                return "等待服务端启动超时。可以稍后在终端执行 ruddan status 看看它的状态。"
            }
        }
    }

    private var process: Process?
    private var timedOut = false

    /// 安装根目录：环境变量 MARINA_HOME，默认 ~/.marina。
    static func installHome() -> String {
        let environment = ProcessInfo.processInfo.environment
        return environment["MARINA_HOME"] ?? NSHomeDirectory() + "/.marina"
    }

    static func launcherPath() -> String {
        installHome() + "/bin/marina"
    }

    /// 启动器的输出里带的界面地址。
    static func firstURL(in text: String) -> URL? {
        guard let expression = try? NSRegularExpression(pattern: #"https?://(?:127\.0\.0\.1|localhost):[0-9]+"#) else {
            return nil
        }
        let range = NSRange(text.startIndex..., in: text)
        guard let match = expression.firstMatch(in: text, range: range),
              let swiftRange = Range(match.range, in: text) else {
            return nil
        }
        return URL(string: String(text[swiftRange]))
    }

    /// 启动器把端口写在安装目录里；输出解析不出来时用它兜底。
    static func urlFromPortFile() -> URL? {
        let file = installHome() + "/run/server.port"
        guard let text = try? String(contentsOfFile: file, encoding: .utf8),
              let port = Int(text.trimmingCharacters(in: .whitespacesAndNewlines)), port > 0, port < 65536 else {
            return nil
        }
        return URL(string: "http://127.0.0.1:\(port)")
    }

    func start(completion: @escaping (Result<URL, Error>) -> Void) {
        let launcher = ServerController.launcherPath()
        guard FileManager.default.isExecutableFile(atPath: launcher) else {
            completion(.failure(StartError.launcherMissing(launcher)))
            return
        }
        let child = Process()
        child.executableURL = URL(fileURLWithPath: launcher)
        child.arguments = ["start"]
        let output = Pipe()
        // 标准错误并进同一个管道：启动失败时，原因通常写在标准错误上。
        child.standardOutput = output
        child.standardError = output
        var collected = Data()
        output.fileHandleForReading.readabilityHandler = { handle in
            collected.append(handle.availableData)
        }
        child.terminationHandler = { [weak self] finished in
            output.fileHandleForReading.readabilityHandler = nil
            let text = String(decoding: collected, as: UTF8.self)
            let status = finished.terminationStatus
            DispatchQueue.main.async {
                // 启动器自己会等 20 秒；被我们掐掉的不算成功。
                guard let self, !self.timedOut else { return }
                guard status == 0,
                      let url = ServerController.firstURL(in: text) ?? ServerController.urlFromPortFile() else {
                    completion(.failure(StartError.failed(text.trimmingCharacters(in: .whitespacesAndNewlines))))
                    return
                }
                completion(.success(url))
            }
        }
        do {
            try child.run()
        } catch {
            completion(.failure(error))
            return
        }
        process = child
        // 启动器正常不会超过半分钟。留出余量，防止它卡在某个等待上把应用拖住。
        DispatchQueue.main.asyncAfter(deadline: .now() + 45) { [weak self] in
            guard let self, let process = self.process, process.isRunning else { return }
            self.timedOut = true
            process.terminate()
            completion(.failure(StartError.timedOut))
        }
    }
}
