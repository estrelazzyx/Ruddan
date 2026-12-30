import Foundation

/// 接收已经按隐私设置生成的横幅。允许的跳转仅限于应用内的通知、收件箱、审查和线程。
struct DesktopNotice {
    let title: String
    let body: String
    let path: String
    let tag: String
    let silent: Bool

    init?(_ input: [String: Any]) {
        guard let tag = input["tag"] as? String,
              tag.utf8.count <= 64,
              tag.range(of: #"\Amarina:(approval|question|ready|failed|quota)(:[0-9a-f]{32})?\z"#,
                        options: .regularExpression) != nil else { return nil }
        self.tag = tag
        self.title = Self.clip(input["title"], limit: 80) ?? "Ruddan"
        self.body = Self.clip(input["body"], limit: 200) ?? ""
        self.path = Self.destination(input["path"])
        self.silent = input["silent"] as? Bool ?? false
    }

    static func destination(_ value: Any?) -> String {
        guard let path = value as? String, path.utf8.count <= 1536 else { return "/notifications" }
        if path == "/inbox" || path == "/notifications" { return path }
        // 通用提醒只允许固定的队列参数和浏览器生成的本机分组号。
        if path.hasPrefix("/notifications?") {
            let group = #"source=[0-9a-f]{32}"#
            let batch = #"after=[0-9]{1,16}&kind=(approval|question|ready|failed|quota)&count=[1-9][0-9]{0,15}(?:&offsets=1(?:\.[1-9][0-9]{0,15})+)?"#
            let pattern = #"\A/notifications\?(?:"# + group + "|" + batch + "(?:&" + group + #")?)\z"#
            return path.range(of: pattern, options: .regularExpression) == nil ? "/notifications" : path
        }
        if path.range(of: #"\A/inbox\?env=[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil { return path }
        for prefix in ["/threads/", "/review/", "/inbox?item="] where path.hasPrefix(prefix) {
            let separator = prefix == "/inbox?item=" ? "&env=" : "?env="
            let parts = String(path.dropFirst(prefix.count)).components(separatedBy: separator)
            guard parts.count == 1 || (parts.count == 2 &&
                parts[1].range(of: #"\A[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil)
            else { return "/notifications" }
            let component = parts[0]
            guard !component.isEmpty,
                  component.range(of: #"\A(?:[a-zA-Z0-9_~.!'()*-]|%[0-9a-fA-F]{2})+\z"#, options: .regularExpression) != nil,
                  let decoded = component.removingPercentEncoding,
                  decoded != "." && decoded != "..",
                  decoded.rangeOfCharacter(from: .controlCharacters) == nil else { return "/notifications" }
            return path
        }
        return "/notifications"
    }

    private static func clip(_ value: Any?, limit: Int) -> String? {
        guard let text = value as? String else { return nil }
        let separators = CharacterSet.controlCharacters.union(.newlines)
            .subtracting(CharacterSet(charactersIn: "\u{200C}\u{200D}"))
        let flattened = text.components(separatedBy: separators).joined(separator: " ")
        let trimmed = flattened.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : String(trimmed.prefix(limit))
    }
}
