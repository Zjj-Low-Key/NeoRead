import Foundation

struct Phone: Decodable, Equatable {
    let id: String
    let name: String
    let pairedAt: String
}

// A paired device has permission, not necessarily a live connection. Only the bridge can
// report that this Mac has a private-network address; don't infer it from the device list.
enum DashboardConnection: Equatable {
    case connecting, login(linkReady: Bool), approval, ready(host: String), unavailable

    init(bridgeState: String?, host: String?, hasLoginURL: Bool) {
        switch bridgeState {
        case "Running":
            if let host, !host.isEmpty { self = .ready(host: host) } else { self = .connecting }
        case "NeedsLogin": self = .login(linkReady: hasLoginURL)
        case "NeedsMachineAuth": self = .approval
        case "Unavailable": self = .unavailable
        default: self = .connecting
        }
    }

    var address: String? { if case .ready(let host) = self { return host }; return nil }

    var badge: (String, String) {
        switch self {
        case .connecting: return ("连接中", "ellipsis.circle")
        case .login: return ("待授权", "key.fill")
        case .approval: return ("待审批", "clock.fill")
        case .ready: return ("已连接", "checkmark.circle.fill")
        case .unavailable: return ("未连接", "exclamationmark.triangle.fill")
        }
    }

    var headline: String {
        switch self {
        case .connecting: return "正在连接私网"
        case .login: return "让这台 Mac 加入私网"
        case .approval: return "等待管理员批准"
        case .ready: return "可以配对新手机了"
        case .unavailable: return "暂时无法连接私网"
        }
    }

    func detail(hasDevices: Bool) -> String {
        switch self {
        case .connecting: return "伴侣正在启动内置 Tailscale，状态会自动更新。"
        case .login: return "在浏览器中授权，让 Mac 和手机加入同一个 Tailscale 私网。"
        case .approval: return "请私网管理员批准这台 Mac。通过后即可配对手机。"
        case .ready: return hasDevices ? "已配对的手机无需重扫。添加新手机时再生成二维码。" : "在安卓伴侣中扫描配对码，连接这台 Mac 的论文库。"
        case .unavailable: return "请检查 Mac 的网络后重试。已配对设备的授权仍会保留。"
        }
    }
}
