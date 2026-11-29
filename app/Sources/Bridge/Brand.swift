import AppKit
import SwiftUI

// MARK: - Brand marks
//
// The sources' own marks, from Simple Icons (CC0, simpleicons.org; 24×24
// viewBox), drawn from their SVG path data: monochrome, tinted like every
// other nav icon. incident.io and Granola aren't there, so they keep a symbol.
// An icon name "brand:<name>" is one of these; anything else is an SF Symbol.

enum Brand: String, CaseIterable {
    case github, linear, slack, vercel, datadog, modal

    static func of(_ icon: String) -> Brand? { icon.hasPrefix("brand:") ? Brand(rawValue: String(icon.dropFirst(6))) : nil }
    var icon: String { "brand:" + rawValue }

    var data: String {
        switch self {
        case .github: return "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"
        case .linear: return "M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z"
        case .slack: return "M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"
        case .vercel: return "m12 1.608 12 20.784H0Z"
        case .datadog: return "M19.57 17.04l-1.997-1.316-1.665 2.782-1.937-.567-1.706 2.604.087.82 9.274-1.71-.538-5.794zm-8.649-2.498l1.488-.204c.241.108.409.15.697.223.45.117.97.23 1.741-.16.18-.088.553-.43.704-.625l6.096-1.106.622 7.527-10.444 1.882zm11.325-2.712l-.602.115L20.488 0 .789 2.285l2.427 19.693 2.306-.334c-.184-.263-.471-.581-.96-.989-.68-.564-.44-1.522-.039-2.127.53-1.022 3.26-2.322 3.106-3.956-.056-.594-.15-1.368-.702-1.898-.02.22.017.432.017.432s-.227-.289-.34-.683c-.112-.15-.2-.199-.319-.4-.085.233-.073.503-.073.503s-.186-.437-.216-.807c-.11.166-.137.48-.137.48s-.241-.69-.186-1.062c-.11-.323-.436-.965-.343-2.424.6.421 1.924.321 2.44-.439.171-.251.288-.939-.086-2.293-.24-.868-.835-2.16-1.066-2.651l-.028.02c.122.395.374 1.223.47 1.625.293 1.218.372 1.642.234 2.204-.116.488-.397.808-1.107 1.165-.71.358-1.653-.514-1.713-.562-.69-.55-1.224-1.447-1.284-1.883-.062-.477.275-.763.445-1.153-.243.07-.514.192-.514.192s.323-.334.722-.624c.165-.109.262-.178.436-.323a9.762 9.762 0 0 0-.456.003s.42-.227.855-.392c-.318-.014-.623-.003-.623-.003s.937-.419 1.678-.727c.509-.208 1.006-.147 1.286.257.367.53.752.817 1.569.996.501-.223.653-.337 1.284-.509.554-.61.99-.688.99-.688s-.216.198-.274.51c.314-.249.66-.455.66-.455s-.134.164-.259.426l.03.043c.366-.22.797-.394.797-.394s-.123.156-.268.358c.277-.002.838.012 1.056.037 1.285.028 1.552-1.374 2.045-1.55.618-.22.894-.353 1.947.68.903.888 1.609 2.477 1.259 2.833-.294.295-.874-.115-1.516-.916a3.466 3.466 0 0 1-.716-1.562 1.533 1.533 0 0 0-.497-.85s.23.51.23.96c0 .246.03 1.165.424 1.68-.039.076-.057.374-.1.43-.458-.554-1.443-.95-1.604-1.067.544.445 1.793 1.468 2.273 2.449.453.927.186 1.777.416 1.997.065.063.976 1.197 1.15 1.767.306.994.019 2.038-.381 2.685l-1.117.174c-.163-.045-.273-.068-.42-.153.08-.143.241-.5.243-.572l-.063-.111c-.348.492-.93.97-1.414 1.245-.633.359-1.363.304-1.838.156-1.348-.415-2.623-1.327-2.93-1.566 0 0-.01.191.048.234.34.383 1.119 1.077 1.872 1.56l-1.605.177.759 5.908c-.337.048-.39.071-.757.124-.325-1.147-.946-1.895-1.624-2.332-.599-.384-1.424-.47-2.214-.314l-.05.059a2.851 2.851 0 0 1 1.863.444c.654.413 1.181 1.481 1.375 2.124.248.822.42 1.7-.248 2.632-.476.662-1.864 1.028-2.986.237.3.481.705.876 1.25.95.809.11 1.577-.03 2.106-.574.452-.464.69-1.434.628-2.456l.714-.104.258 1.834 11.827-1.424zM15.05 6.848c-.034.075-.085.125-.007.37l.004.014.013.032.032.073c.14.287.295.558.552.696.067-.011.136-.019.207-.023.242-.01.395.028.492.08.009-.048.01-.119.005-.222-.018-.364.072-.982-.626-1.308-.264-.122-.634-.084-.757.068a.302.302 0 0 1 .058.013c.186.066.06.13.027.207m1.958 3.392c-.092-.05-.52-.03-.821.005-.574.068-1.193.267-1.328.372-.247.191-.135.523.047.66.511.382.96.638 1.432.575.29-.038.546-.497.728-.914.124-.288.124-.598-.058-.698m-5.077-2.942c.162-.154-.805-.355-1.556.156-.554.378-.571 1.187-.041 1.646.053.046.096.078.137.104a4.77 4.77 0 0 1 1.396-.412c.113-.125.243-.345.21-.745-.044-.542-.455-.456-.146-.749"
        case .modal: return "M4.89 5.57 0 14.002l2.521 4.4h5.05l4.396-7.718 4.512 7.709 4.996.037L24 14.057l-4.857-8.452-5.073-.015-2.076 3.598L9.94 5.57Zm.837.729h3.787l1.845 3.252H7.572Zm9.189.021 3.803.012 4.228 7.355-3.736-.027zm-9.82.346L6.94 9.914l-4.209 7.389-1.892-3.3Zm9.187.014 4.297 7.343-1.892 3.282-4.3-7.344zm-6.713 3.6h3.79l-4.212 7.394H3.361Zm11.64 4.109 3.74.027-1.893 3.281-3.74-.027z"
        }
    }

    /// Parsed once per brand, in the 24×24 viewBox.
    static let paths: [Brand: Path] = Dictionary(uniqueKeysWithValues: allCases.map { ($0, SVGPath.parse($0.data)) })
    /// For menus (they take images): a 16pt template, tinted by the menu.
    static let images: [Brand: NSImage] = Dictionary(uniqueKeysWithValues: allCases.map { b in
        let img = NSImage(size: NSSize(width: 16, height: 16), flipped: true) { r in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            ctx.addPath(BrandShape(brand: b).path(in: r.insetBy(dx: 1.5, dy: 1.5)).cgPath)
            ctx.setFillColor(NSColor.black.cgColor)
            ctx.fillPath()
            return true
        }
        img.isTemplate = true
        return (b, img)
    })
}

/// A brand's mark, fitted into its frame.
struct BrandShape: Shape {
    let brand: Brand
    func path(in rect: CGRect) -> Path {
        let s = min(rect.width, rect.height) / 24
        return (Brand.paths[brand] ?? Path()).applying(CGAffineTransform(translationX: rect.midX - 12 * s, y: rect.midY - 12 * s).scaledBy(x: s, y: s))
    }
}

/// A nav icon at `size`: a brand's mark or an SF Symbol, tinted by the foreground style.
struct NavIcon: View {
    let icon: String
    var size: CGFloat = 13.5
    var weight: Font.Weight = .medium

    var body: some View {
        if let b = Brand.of(icon) {
            // A mark fills its box where a symbol has air round it.
            BrandShape(brand: b).frame(width: size * 0.92, height: size * 0.92).frame(width: size, height: size)
        } else {
            Image(systemName: icon).font(.system(size: size, weight: weight))
        }
    }
}

/// A menu item's image for an icon name (menus only take images).
func menuImage(_ icon: String) -> Image { Brand.of(icon).flatMap { Brand.images[$0] }.map { Image(nsImage: $0) } ?? Image(systemName: icon) }

// MARK: - SVG path data

/// Path data (`d`) into a SwiftUI Path: every command, absolute and relative,
/// implicit repeats, arcs as Béziers. Malformed data stops where it breaks.
enum SVGPath {
    static func parse(_ d: String) -> Path {
        var p = Path()
        var r = Reader(Array(d.utf8))
        var cur = CGPoint.zero, start = CGPoint.zero
        var cubic: CGPoint? = nil, quad: CGPoint? = nil
        var cmd: UInt8 = 0
        while r.more() {
            if let c = r.command() { cmd = c } else if cmd == 0 { break }
            let rel = cmd >= 97
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { rel ? CGPoint(x: cur.x + x, y: cur.y + y) : CGPoint(x: x, y: y) }
            var c1: CGPoint? = nil, q1: CGPoint? = nil
            switch cmd | 0x20 {
            case UInt8(ascii: "m"):
                guard let x = r.number(), let y = r.number() else { return p }
                cur = pt(x, y); start = cur
                p.move(to: cur)
                cmd = rel ? UInt8(ascii: "l") : UInt8(ascii: "L")
            case UInt8(ascii: "l"):
                guard let x = r.number(), let y = r.number() else { return p }
                cur = pt(x, y); p.addLine(to: cur)
            case UInt8(ascii: "h"):
                guard let x = r.number() else { return p }
                cur = CGPoint(x: rel ? cur.x + x : x, y: cur.y); p.addLine(to: cur)
            case UInt8(ascii: "v"):
                guard let y = r.number() else { return p }
                cur = CGPoint(x: cur.x, y: rel ? cur.y + y : y); p.addLine(to: cur)
            case UInt8(ascii: "c"):
                guard let a = r.number(), let b = r.number(), let c = r.number(), let e = r.number(), let x = r.number(), let y = r.number() else { return p }
                let k1 = pt(a, b), k2 = pt(c, e)
                cur = pt(x, y); p.addCurve(to: cur, control1: k1, control2: k2)
                c1 = k2
            case UInt8(ascii: "s"):
                guard let c = r.number(), let e = r.number(), let x = r.number(), let y = r.number() else { return p }
                let k1 = cubic.map { CGPoint(x: 2 * cur.x - $0.x, y: 2 * cur.y - $0.y) } ?? cur, k2 = pt(c, e)
                cur = pt(x, y); p.addCurve(to: cur, control1: k1, control2: k2)
                c1 = k2
            case UInt8(ascii: "q"):
                guard let a = r.number(), let b = r.number(), let x = r.number(), let y = r.number() else { return p }
                let k = pt(a, b)
                cur = pt(x, y); p.addQuadCurve(to: cur, control: k)
                q1 = k
            case UInt8(ascii: "t"):
                guard let x = r.number(), let y = r.number() else { return p }
                let k = quad.map { CGPoint(x: 2 * cur.x - $0.x, y: 2 * cur.y - $0.y) } ?? cur
                cur = pt(x, y); p.addQuadCurve(to: cur, control: k)
                q1 = k
            case UInt8(ascii: "a"):
                guard let rx = r.number(), let ry = r.number(), let rot = r.number(), let large = r.flag(), let sweep = r.flag(), let x = r.number(), let y = r.number() else { return p }
                let end = pt(x, y)
                arc(&p, from: cur, to: end, rx: rx, ry: ry, degrees: rot, large: large, sweep: sweep)
                cur = end
            case UInt8(ascii: "z"):
                p.closeSubpath()
                cur = start
                // A number right after Z has nothing to repeat.
                cmd = 0
            default:
                return p
            }
            cubic = c1
            quad = q1
        }
        return p
    }

    /// SVG's endpoint arc as cubic Béziers of at most 90° (SVG 1.1, F.6.5).
    static func arc(_ p: inout Path, from a: CGPoint, to b: CGPoint, rx: CGFloat, ry: CGFloat, degrees: CGFloat, large: Bool, sweep: Bool) {
        guard a != b else { return }
        var rx = abs(rx), ry = abs(ry)
        guard rx > 0, ry > 0 else { return p.addLine(to: b) }
        let phi = degrees * .pi / 180, cs = cos(phi), sn = sin(phi)
        let dx = (a.x - b.x) / 2, dy = (a.y - b.y) / 2
        let x1 = cs * dx + sn * dy, y1 = -sn * dx + cs * dy
        let lambda = x1 * x1 / (rx * rx) + y1 * y1 / (ry * ry)
        if lambda > 1 { rx *= lambda.squareRoot(); ry *= lambda.squareRoot() }
        let den = rx * rx * y1 * y1 + ry * ry * x1 * x1
        var k = den == 0 ? 0 : max(0, (rx * rx * ry * ry - den) / den).squareRoot()
        if large == sweep { k = -k }
        let cx1 = k * rx * y1 / ry, cy1 = -k * ry * x1 / rx
        let cx = cs * cx1 - sn * cy1 + (a.x + b.x) / 2, cy = sn * cx1 + cs * cy1 + (a.y + b.y) / 2
        func angle(_ ux: CGFloat, _ uy: CGFloat, _ vx: CGFloat, _ vy: CGFloat) -> CGFloat { atan2(ux * vy - uy * vx, ux * vx + uy * vy) }
        let ux = (x1 - cx1) / rx, uy = (y1 - cy1) / ry
        var theta = angle(1, 0, ux, uy)
        var delta = angle(ux, uy, (-x1 - cx1) / rx, (-y1 - cy1) / ry)
        if !sweep && delta > 0 { delta -= 2 * .pi } else if sweep && delta < 0 { delta += 2 * .pi }
        let n = max(1, Int((abs(delta) / (.pi / 2)).rounded(.up)))
        let step = delta / CGFloat(n), t = 4 / 3 * tan(step / 4)
        func on(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: cx + rx * x * cs - ry * y * sn, y: cy + rx * x * sn + ry * y * cs) }
        for _ in 0..<n {
            let (c1, s1, c2, s2) = (cos(theta), sin(theta), cos(theta + step), sin(theta + step))
            p.addCurve(to: on(c2, s2), control1: on(c1 - t * s1, s1 + t * c1), control2: on(c2 + t * s2, s2 - t * c2))
            theta += step
        }
    }

    /// Commands, numbers ("-.5", "1e-3", ".3.3") and arc flags, over the bytes.
    struct Reader {
        let b: [UInt8]
        var i = 0
        init(_ b: [UInt8]) { self.b = b }

        mutating func skip() { while i < b.count, b[i] == 32 || b[i] == 44 || (9...13).contains(b[i]) { i += 1 } }
        mutating func more() -> Bool { skip(); return i < b.count }

        mutating func command() -> UInt8? {
            skip()
            guard i < b.count, (65...90).contains(b[i]) || (97...122).contains(b[i]), b[i] != 101, b[i] != 69 else { return nil }
            defer { i += 1 }
            return b[i]
        }

        mutating func flag() -> Bool? {
            skip()
            guard i < b.count, b[i] == 48 || b[i] == 49 else { return nil }
            defer { i += 1 }
            return b[i] == 49
        }

        mutating func number() -> CGFloat? {
            skip()
            let from = i
            if i < b.count, b[i] == 43 || b[i] == 45 { i += 1 }
            var digits = false, dot = false
            while i < b.count {
                if (48...57).contains(b[i]) { digits = true } else if b[i] == 46, !dot { dot = true } else { break }
                i += 1
            }
            if digits, i < b.count, b[i] == 101 || b[i] == 69 {
                var j = i + 1
                if j < b.count, b[j] == 43 || b[j] == 45 { j += 1 }
                if j < b.count, (48...57).contains(b[j]) {
                    i = j
                    while i < b.count, (48...57).contains(b[i]) { i += 1 }
                }
            }
            guard digits, let v = Double(String(decoding: b[from..<i], as: UTF8.self)) else { i = from; return nil }
            return CGFloat(v)
        }
    }
}
