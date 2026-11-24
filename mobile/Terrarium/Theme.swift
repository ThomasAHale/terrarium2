import SwiftUI

// Colours from mockups/index.html (dark theme).
extension Color {
    init(hex: UInt32) {
        self.init(red: Double((hex >> 16) & 0xff) / 255, green: Double((hex >> 8) & 0xff) / 255, blue: Double(hex & 0xff) / 255)
    }
}

enum Theme {
    static let bg = Color(hex: 0x1c1c1d)
    static let panel = Color(hex: 0x232325)
    static let card = Color(hex: 0x2a2a2d)
    static let line = Color(hex: 0x3c3c41)
    static let tx = Color(hex: 0xe8e8ea)
    static let mu = Color(hex: 0x9b9ba2)
    static let dim = Color(hex: 0x6e6e75)
    static let ac = Color(hex: 0x5b7cfa)
    static let ac2 = Color(hex: 0x3d56c9)
    static let ok = Color(hex: 0x46a758)
    static let warn = Color(hex: 0xe2b93b)
    static let bar = Color(hex: 0x141415)
    static let stoppedBar = Color(hex: 0x2a1416)
    static let red = Color(hex: 0xff9ea1)

    static func priority(_ p: Int) -> (bg: Color, fg: Color) {
        switch p {
        case 0: return (Color(hex: 0x3d1c1e), Color(hex: 0xff8e91))
        case 1: return (Color(hex: 0x3b2717), Color(hex: 0xffb27a))
        case 2: return (Color(hex: 0x1f2a40), Color(hex: 0xa5bbf0))
        default: return (Color(hex: 0x2a2a2e), Color(hex: 0xa9a9b0))
        }
    }

    static func kind(_ k: String?) -> (label: String, bg: Color, fg: Color) {
        switch k {
        case "signoff": return ("SIGN-OFF", Color(hex: 0x232a45), Color(hex: 0xa8b9ff))
        case "budget": return ("BUDGET", Color(hex: 0x3d1c1e), Color(hex: 0xff8e91))
        default: return ("QUESTION", Color(hex: 0x3b3216), Color(hex: 0xf3d26a))
        }
    }

    static func status(_ s: String?) -> Color {
        switch s {
        case "working": return ok
        case "waiting": return warn
        default: return dim
        }
    }

    static let avatars: [UInt32] = [0x7dd3fc, 0x86efac, 0xfcd34d, 0xf9a8d4, 0xfdba74, 0xa5b4fc, 0xc4b5fd]
}

struct PriorityChip: View {
    let priority: Int?
    var body: some View {
        let p = priority ?? 2
        let c = Theme.priority(p)
        Text("P\(p)")
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(c.bg, in: RoundedRectangle(cornerRadius: 5))
            .foregroundStyle(c.fg)
    }
}

struct Dot: View {
    let color: Color
    var body: some View { Circle().fill(color).frame(width: 7, height: 7) }
}

struct Avatar: View {
    let staff: Staff
    var body: some View {
        let words = staff.name.split(separator: " ")
        let initials = words.prefix(2).compactMap { $0.first.map(String.init) }.joined().uppercased()
        let n = staff.id.unicodeScalars.reduce(0) { $0 + Int($1.value) }
        Text(initials.isEmpty ? "?" : initials)
            .font(.system(size: 10, weight: .bold))
            .foregroundStyle(Color(hex: 0x111111))
            .frame(width: 22, height: 22)
            .background(Color(hex: staff.role == "Advisor" ? 0xc4b5fd : Theme.avatars[n % Theme.avatars.count]), in: Circle())
    }
}

struct ProgressTrack: View {
    let pct: Int
    var height: CGFloat = 6
    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(Color(hex: 0x2d2d31))
                Capsule()
                    .fill(LinearGradient(colors: [Theme.ac2, Theme.ac], startPoint: .leading, endPoint: .trailing))
                    .frame(width: g.size.width * CGFloat(min(max(pct, 0), 100)) / 100)
            }
        }
        .frame(height: height)
    }
}

/// Small pill button in the mockup's ok / neutral / no styles.
struct Pill: ButtonStyle {
    enum Kind { case ok, neutral, no, primary }
    var kind: Kind = .neutral
    func makeBody(configuration: Configuration) -> some View {
        let (bg, border, fg): (Color, Color, Color) = {
            switch kind {
            case .ok: return (Color(hex: 0x1f3324), Color(hex: 0x2f5a38), Color(hex: 0x8fdc9d))
            case .no: return (Color(hex: 0x351e20), Color(hex: 0x5f2a2e), Color(hex: 0xff9ea1))
            case .primary: return (Theme.ac, Theme.ac, .white)
            case .neutral: return (Theme.card, Theme.line, Theme.tx)
            }
        }()
        return configuration.label
            .font(.footnote.weight(.medium))
            .lineLimit(1)
            .padding(.horizontal, 11).padding(.vertical, 6)
            .background(bg, in: RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).stroke(border))
            .foregroundStyle(fg)
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

extension View {
    /// Dark list look used on every screen.
    func darkList() -> some View {
        scrollContentBackground(.hidden).background(Theme.bg)
    }
}
