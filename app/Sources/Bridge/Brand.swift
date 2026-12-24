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
    static let images: [Brand: NSImage] = Dictionary(uniqueKeysWithValues: allCases.map { ($0, templateImage(BrandShape(brand: $0).path(in: menuBox))) })
}

/// Where a mark sits in a menu's 16pt image.
let menuBox = CGRect(x: 1.5, y: 1.5, width: 13, height: 13)

/// A mark as a template image, for menus: macOS tints it like a symbol.
func templateImage(_ mark: Path, evenOdd: Bool = false) -> NSImage {
    let img = NSImage(size: NSSize(width: 16, height: 16), flipped: true) { _ in
        guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
        ctx.addPath(mark.cgPath)
        ctx.setFillColor(NSColor.black.cgColor)
        ctx.fillPath(using: evenOdd ? .evenOdd : .winding)
        return true
    }
    img.isTemplate = true
    return img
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

// MARK: - Agent marks
//
// Claude, Codex, Cursor and Devin as their makers publish them: the path data
// of Anthropic's Claude Spark, the blossom in OpenAI's Codex lockup, Cursor's
// 2D cube and Devin's symbol, from each one's brand kit (links in docs/dev/app.md).
// Bare at every size: Claude's spark in its Clay, the other three in the text
// colour, as their kits ship them in one colour.

extension AgentKind {
    var markData: String {
        switch self {
        case .claude: return "M18.7657 62.4437L37.1822 52.1167L37.4857 51.2122L37.1822 50.7085H36.2715L33.1852 50.5208L22.6615 50.2391L13.5545 49.8636L4.70044 49.3942L2.47428 48.9248L0.399902 46.1553L0.602281 44.794L2.47428 43.5266L5.15579 43.7613L11.0754 44.1837L19.98 44.794L26.4055 45.1695L35.9679 46.1553H37.4857L37.6881 45.545L37.1822 45.1695L36.7774 44.794L27.5692 38.5508L17.6021 31.9791L12.3908 28.1769L9.60812 26.2524L8.19147 24.4686L7.58433 20.5256L10.1141 17.7091L13.5545 17.9438L14.4146 18.1785L17.9056 20.8542L25.343 26.6279L35.0572 33.7629L36.4739 34.9364L37.0443 34.5514L37.1316 34.2792L36.4739 33.1996L31.212 23.6706L25.596 13.9539L23.0663 9.91695L22.4086 7.52296C22.1538 6.51831 22.0038 5.68714 22.0038 4.65957L24.8877 0.716544L26.5067 0.200195L30.4025 0.716544L32.0215 2.12477L34.4501 7.66379L38.3458 16.3478L44.4172 28.1769L46.188 31.6975L47.1493 34.9364L47.5035 35.9222H48.1106V35.3589L48.6166 28.6933L49.5273 20.5256L50.438 10.0108L50.7415 7.05356L52.2088 3.48605L55.1433 1.56148L57.42 2.64112L59.292 5.31674L59.039 7.05356L57.926 14.2824L55.7504 25.5952L54.3337 33.1996H55.1433L56.1046 32.2138L59.9497 27.1442L66.3752 19.0704L69.2085 15.8784L72.5478 12.3579L74.6728 10.668H78.7203L81.6548 15.0804L80.3394 19.6337L76.1906 24.8911L72.7502 29.3504L67.8172 35.9595L64.7562 41.2734L65.0307 41.7118L65.7681 41.6489L76.8989 39.255L82.9197 38.1753L90.1041 36.9549L93.3422 38.457L93.6963 40.006L92.4315 43.151L84.7411 45.0287L75.7353 46.8594L62.3244 50.0164L62.1759 50.1358L62.3512 50.3958L68.399 50.9432L70.9794 51.084H77.3037L89.0922 51.9759L92.1785 53.9944L93.9999 56.4822L93.6963 58.4068L88.9404 60.8008L82.5655 59.2987L67.6401 55.7312L62.5301 54.4638H61.8217V54.8862L66.0717 59.064L73.9139 66.1051L83.6786 75.2116L84.1845 77.4648L82.9197 79.2485L81.6042 79.0608L73.0032 72.5829L69.6639 69.6726L62.1759 63.3356H61.67V63.9928L63.3902 66.5276L72.5478 80.2812L73.0032 84.5059L72.3454 85.8672L69.9675 86.7121L67.3871 86.2427L61.9735 78.6852L56.4587 70.2359L52.0064 62.6315L51.4687 62.971L48.8189 91.2654L47.6047 92.7206L44.7714 93.8002L42.3934 92.0164L41.1286 89.1061L42.3934 83.3324L43.9113 75.8219L45.1255 69.8604L46.2386 62.4437L46.9184 59.9661L46.8583 59.8003L46.3153 59.8916L40.7238 67.5603L32.2239 79.0608L25.4948 86.2427L23.8758 86.8999L21.0931 85.4447L21.3461 82.863L22.9145 80.5629L32.2239 68.7338L37.8399 61.3641L41.4594 57.1337L41.4242 56.5218L41.2244 56.5048L16.489 72.6299L12.0873 73.1932L10.1647 71.4094L10.4176 68.4991L11.3283 67.5603L18.7657 62.4437Z"
        case .codex: return "M252.696 108.76C289.08 99.0102 326.139 110.262 351.012 135.082C384.964 126.023 422.686 134.81 449.319 161.442C475.953 188.076 484.738 225.801 475.679 259.75V259.753C500.503 284.626 511.752 321.686 502.005 358.069C492.257 394.45 463.982 420.921 430.049 430.052C420.92 463.983 394.451 492.258 358.068 502.006C321.687 511.753 284.624 500.5 259.752 475.68C225.799 484.74 188.077 475.954 161.445 449.321C134.812 422.688 126.024 384.963 135.084 351.014C110.261 326.14 99.0114 289.081 108.759 252.697C118.506 216.317 146.783 189.845 180.714 180.715C189.843 146.784 216.313 118.508 252.696 108.76ZM374.148 406.988C374.148 411.112 371.948 414.926 368.375 416.987L283.614 465.922C302.37 480.4 327.428 486.272 352.081 479.667C386.848 470.35 409.91 439.142 410.396 404.85V317.594C410.396 314.958 408.967 312.501 406.686 311.183L374.148 292.396V406.988ZM251.77 415.736C248.2 417.798 243.798 417.798 240.225 415.736L155.466 366.801C152.307 390.285 159.749 414.92 177.797 432.969H177.794C203.246 458.417 241.803 462.784 271.745 446.06L347.315 402.431C349.6 401.113 351.012 398.647 351.012 396.011V358.441L251.77 415.736ZM368.459 220.543C366.178 219.225 363.333 219.234 361.052 220.552L328.514 239.339L427.756 296.634C431.33 298.696 433.529 302.51 433.529 306.634V404.505C455.446 395.501 473.061 376.736 479.666 352.083C488.98 317.319 473.485 281.741 444.029 264.172L368.459 220.543ZM177.234 206.261C155.317 215.265 137.703 234.031 131.098 258.683C121.784 293.447 137.278 329.026 166.734 346.593L242.304 390.223C244.586 391.541 247.429 391.533 249.711 390.215L282.249 371.428L183.008 314.132C179.435 312.069 177.234 308.257 177.234 304.133V206.261ZM259.749 279.037V331.73L305.382 358.075L351.015 331.73V279.037L305.382 252.692L259.749 279.037ZM327.15 144.844C308.393 130.367 283.335 124.495 258.682 131.1C223.916 140.416 200.854 171.625 200.367 205.916V293.173C200.368 295.809 201.797 298.266 204.079 299.584L236.616 318.37V203.777C236.616 199.654 238.816 195.84 242.389 193.779L327.15 144.844ZM432.97 177.798C407.517 152.348 368.961 147.981 339.018 164.705L263.448 208.335C261.164 209.653 259.752 212.12 259.752 214.755V252.326L358.993 195.029C362.563 192.967 366.966 192.967 370.539 195.029L455.297 243.966C458.458 220.482 451.015 195.847 432.967 177.798H432.97Z"
        case .cursor: return "M457.43,125.94L244.42,2.96c-6.84-3.95-15.28-3.95-22.12,0L9.3,125.94c-5.75,3.32-9.3,9.46-9.3,16.11v247.99c0,6.65,3.55,12.79,9.3,16.11l213.01,122.98c6.84,3.95,15.28,3.95,22.12,0l213.01-122.98c5.75-3.32,9.3-9.46,9.3-16.11v-247.99c0-6.65-3.55-12.79-9.3-16.11h-.01ZM444.05,151.99l-205.63,356.16c-1.39,2.4-5.06,1.42-5.06-1.36v-233.21c0-4.66-2.49-8.97-6.53-11.31L24.87,145.67c-2.4-1.39-1.42-5.06,1.36-5.06h411.26c5.84,0,9.49,6.33,6.57,11.39h-.01Z"
        case .devin: return "M33.1189 32.7527C30.5321 31.2671 27.3324 31.2671 24.7353 32.7527L18.045 36.6068C17.8268 36.7211 17.5983 36.825 17.3594 36.8873C17.3074 36.9081 17.2659 36.9185 17.2139 36.9185C16.9854 36.9704 16.7464 37.0016 16.5179 37.012H16.4867C16.4867 37.012 16.4348 37.012 16.414 37.0016C16.1958 37.0016 15.9881 36.9704 15.7699 36.9185C15.7387 36.9185 15.6972 36.9081 15.6556 36.8873C15.4271 36.825 15.2089 36.7315 15.0011 36.6172C14.9804 36.6068 14.9492 36.5964 14.9388 36.586L1.55829 28.8881C0.602539 28.3375 0.0103886 27.3194 0.0103886 26.2182V10.8015C0.0103886 9.68997 0.602539 8.66149 1.55829 8.12129L14.9388 0.412947C15.8946 -0.137649 17.0789 -0.137649 18.0346 0.412947L31.4151 8.12129C31.4151 8.12129 31.4463 8.15245 31.4671 8.15245C31.6748 8.26673 31.8722 8.42256 32.0384 8.58877C32.0696 8.61994 32.0904 8.64072 32.1112 8.67188C32.2566 8.82771 32.3917 9.00432 32.5059 9.19131C32.5267 9.22248 32.5371 9.24326 32.5579 9.28481C32.6721 9.49258 32.7656 9.70035 32.828 9.93929C32.8488 9.99123 32.8591 10.0328 32.8591 10.0847C32.9111 10.3133 32.9526 10.5626 32.9526 10.8119V18.5203C32.9526 21.4914 34.5525 24.2652 37.1392 25.7507C39.726 27.2363 42.9257 27.2363 45.5228 25.7507L52.2131 21.8966C52.4313 21.7823 52.6598 21.6784 52.8988 21.6161C52.9507 21.5953 52.9922 21.5849 53.0442 21.5849C53.2727 21.533 53.5117 21.5018 53.7402 21.4914H53.8441C54.0727 21.4914 54.2804 21.5226 54.4986 21.5745C54.5298 21.5745 54.5713 21.5849 54.6025 21.5953C54.831 21.6576 55.0492 21.7511 55.2674 21.8654C55.2881 21.8758 55.3193 21.8862 55.3297 21.8966L68.7102 29.6049C69.666 30.1555 70.2581 31.1736 70.2581 32.2748V47.6915C70.2581 48.7927 69.6763 49.8211 68.7102 50.3613L55.3297 58.0697C55.3297 58.0697 55.2777 58.0904 55.2674 58.1008C55.0492 58.2151 54.8414 58.3086 54.6025 58.3709C54.5713 58.3813 54.5298 58.3917 54.4882 58.4021C54.27 58.4541 54.0623 58.4748 53.8441 58.4852C53.8129 58.4852 53.7922 58.4956 53.7714 58.4956H53.7402C53.5117 58.4956 53.2727 58.4644 53.0442 58.4021C52.9922 58.3917 52.9507 58.3709 52.8988 58.3709C52.6702 58.3086 52.4417 58.2151 52.2131 58.0905L45.5228 54.2363C42.9361 52.7507 39.7364 52.7507 37.1496 54.2363C34.5733 55.7218 32.963 58.4956 32.963 61.4771V69.1855C32.963 69.4348 32.9319 69.6737 32.8695 69.9127C32.8591 69.9646 32.8488 70.0166 32.8384 70.0581C32.776 70.2867 32.6825 70.5048 32.5683 70.7126C32.5475 70.7438 32.5371 70.7645 32.5059 70.8061C32.3917 70.9931 32.267 71.1697 32.1008 71.3255C32.0696 71.3567 32.0488 71.3775 32.0281 71.4086C31.8618 71.5749 31.6645 71.7203 31.4567 71.845C31.4359 71.8553 31.4255 71.8761 31.4047 71.8761L18.0242 79.5845C17.5463 79.865 17.0061 80 16.4763 80C15.9465 80 15.4063 79.8546 14.9284 79.5845L1.5479 71.8761C0.59215 71.3255 0 70.3074 0 69.2063V53.7896C0 52.6884 0.581762 51.6599 1.5479 51.1197L14.9284 43.4114C14.9284 43.4114 14.9804 43.3906 14.9908 43.3802C15.2089 43.2659 15.4167 43.1724 15.6452 43.1101C15.6764 43.1101 15.7076 43.1101 15.7491 43.0893C15.9673 43.0374 16.1854 43.0062 16.4036 43.0062H16.5075C16.736 43.0062 16.975 43.0374 17.2035 43.0997C17.2555 43.1101 17.297 43.1309 17.3386 43.1309C17.5671 43.1932 17.7957 43.2867 18.0242 43.4114L24.7145 47.2655C27.2909 48.7511 30.5009 48.7511 33.0877 47.2655C35.6641 45.78 37.2743 43.0062 37.2743 40.0247C37.2743 37.0431 35.6745 34.2798 33.0877 32.7838V32.7527H33.1085H33.1189Z"
        }
    }

    /// The blossom's rings are cut out even-odd, as its SVG says.
    var markFill: FillStyle { FillStyle(eoFill: self == .codex) }
    /// Solid marks look bigger than open ones at the same size.
    var markScale: CGFloat { self == .cursor || self == .devin ? 0.92 : 1 }

    /// Parsed once: centred on the origin, the longer side 1.
    static let marks: [AgentKind: Path] = Dictionary(uniqueKeysWithValues: allCases.map { a in
        let p = SVGPath.parse(a.markData), b = p.cgPath.boundingBoxOfPath, s = 1 / max(b.width, b.height)
        return (a, p.applying(CGAffineTransform(scaleX: s, y: s).translatedBy(x: -b.midX, y: -b.midY)))
    })
    static let menuImages: [AgentKind: NSImage] = Dictionary(uniqueKeysWithValues: allCases.map { ($0, templateImage(AgentShape(agent: $0).path(in: menuBox), evenOdd: $0 == .codex)) })
    /// For menus: the mark as a template, tinted by the menu.
    var menuImage: Image { Image(nsImage: AgentKind.menuImages[self] ?? NSImage()) }
}

/// An agent's mark, fitted into its frame by its own bounds.
struct AgentShape: Shape {
    let agent: AgentKind
    func path(in rect: CGRect) -> Path {
        let s = min(rect.width, rect.height) * agent.markScale
        return (AgentKind.marks[agent] ?? Path()).applying(CGAffineTransform(translationX: rect.midX, y: rect.midY).scaledBy(x: s, y: s))
    }
}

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
