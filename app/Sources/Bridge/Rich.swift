import AppKit
import SwiftUI

// MARK: - Selectable rich text
//
// SwiftUI's `.textSelection(.enabled)` selects inside one `Text` at a time, so
// a reply rendered as a stack of paragraphs could only be selected a
// paragraph at a time. RichText draws a whole block of Markdown (or any
// attributed string) in one TextKit 1 NSTextView: drag across headings,
// lists and code, ⌘A, ⌘C, Look Up and Services all work like a native app.

struct RichText: NSViewRepresentable {
    /// Changes whenever the content or the zoom does; the attributed string is rebuilt only then.
    let key: String
    let build: () -> NSAttributedString

    /// `build` makes the text at 100%; it's brought to the app's zoom here.
    init(key: String, build: @escaping () -> NSAttributedString) {
        let zoom = Zoom.shared.factor
        self.key = zoom == 1 ? key : "\(key)|z\(zoom)"
        self.build = { RichZoom.scaled(build(), zoom) }
    }

    init(markdown: String, size: CGFloat = 13, color: NSColor = NT.text) {
        self.init(key: "md|\(size)|\(color.hash)|\(markdown)") { RichMarkdown.render(markdown, size: size, color: color) }
    }

    init(plain: String, font: NSFont = .monospacedSystemFont(ofSize: 11, weight: .regular), color: NSColor = NT.text2) {
        self.init(key: "plain|\(font.pointSize)|\(color.hash)|\(plain)") {
            let p = NSMutableParagraphStyle()
            p.lineSpacing = 2
            return NSAttributedString(string: plain, attributes: [.font: font, .foregroundColor: color, .paragraphStyle: p])
        }
    }

    func makeNSView(context: Context) -> RichTextView { RichTextView() }

    func updateNSView(_ v: RichTextView, context: Context) {
        v.transcript = context.environment.transcriptSelection
        if v.key != key { v.set(RichCache.get(key, build), key: key) }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView v: RichTextView, context: Context) -> CGSize? {
        let w = proposal.width.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
        return v.fit(width: w ?? 10_000, natural: w == nil)
    }
}

/// Rich text made at 100% brought to the app's zoom: its fonts, paragraph
/// spacing, indents and tab stops, and its blocks' padding and margins
/// (hairline borders stay 1pt). Blocks are scaled in place, so the text must
/// be freshly made: RichText's builds, the Markdown editor's restyling.
enum RichZoom {
    static func scaled(_ s: NSAttributedString, _ f: CGFloat) -> NSAttributedString {
        guard f != 1 else { return s }
        let out = NSMutableAttributedString(attributedString: s)
        scale(out, f)
        return out
    }

    static func scale(_ s: NSMutableAttributedString, _ f: CGFloat) {
        guard f != 1, s.length > 0 else { return }
        var blocks = Set<ObjectIdentifier>()
        s.beginEditing()
        s.enumerateAttributes(in: NSRange(location: 0, length: s.length)) { a, r, _ in s.setAttributes(scaled(a, f, blocks: &blocks), range: r) }
        s.endEditing()
    }

    static func scaled(_ a: [NSAttributedString.Key: Any], _ f: CGFloat) -> [NSAttributedString.Key: Any] {
        var blocks = Set<ObjectIdentifier>()
        return scaled(a, f, blocks: &blocks)
    }

    private static func scaled(_ a: [NSAttributedString.Key: Any], _ f: CGFloat, blocks: inout Set<ObjectIdentifier>) -> [NSAttributedString.Key: Any] {
        guard f != 1 else { return a }
        var out = a
        if let font = a[.font] as? NSFont { out[.font] = NSFont(descriptor: font.fontDescriptor, size: font.pointSize * f) ?? font }
        if let p = (a[.paragraphStyle] as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle {
            p.lineSpacing *= f
            p.paragraphSpacing *= f
            p.paragraphSpacingBefore *= f
            p.firstLineHeadIndent *= f
            p.headIndent *= f
            p.tailIndent *= f
            p.minimumLineHeight *= f
            p.maximumLineHeight *= f
            p.defaultTabInterval *= f
            p.tabStops = p.tabStops.map { NSTextTab(textAlignment: $0.alignment, location: $0.location * f, options: $0.options) }
            for b in p.textBlocks where blocks.insert(ObjectIdentifier(b)).inserted {
                for layer in [NSTextBlock.Layer.padding, .margin] {
                    for edge in [NSRectEdge.minX, .minY, .maxX, .maxY] where b.widthValueType(for: layer, edge: edge) == .absoluteValueType {
                        let w = b.width(for: layer, edge: edge)
                        if w > 1 { b.setWidth(w * f, type: .absoluteValueType, for: layer, edge: edge) }
                    }
                }
            }
            out[.paragraphStyle] = p
        }
        return out
    }
}

/// Rendered blocks shared across views: a chat switched back to, a pane
/// reopened or a message scrolled back into a lazy stack draws from here
/// instead of parsing its Markdown again. Bounded by characters held.
enum RichCache {
    private static let cache: NSCache<NSString, NSAttributedString> = {
        let c = NSCache<NSString, NSAttributedString>()
        c.totalCostLimit = 12_000_000
        return c
    }()

    static func get(_ key: String, _ build: () -> NSAttributedString) -> NSAttributedString {
        let k = key as NSString
        if let hit = cache.object(forKey: k) { return hit }
        let s = build()
        cache.setObject(s, forKey: k, cost: s.length + k.length)
        return s
    }
}

final class RichTextView: NSTextView {
    private(set) var key = ""
    private var heights: [CGFloat: CGSize] = [:]
    /// The zoom its buttons were made at.
    private var zoom: CGFloat = 1
    private var copyButtons: [NSButton] = []
    /// Code blocks, as ranges in the text, for their copy buttons.
    var codeRanges: [NSRange] = []
    /// Tables, as ranges in the text and where they're drawn: a hovered one
    /// shows Copy table and Copy as image at its top right.
    private(set) var tableRanges: [NSRange] = []
    private var tableRects: [NSRect] = []
    private var tableTools: TableTools?
    private var hoverArea: NSTrackingArea?
    var hoveredTable: Int? { didSet { if hoveredTable != oldValue { placeTableTools() } } }
    /// The transcript's selection, when this text is in one (its chip).
    weak var transcript: TranscriptSelection? { didSet { if transcript !== oldValue { transcript?.texts.add(self) } } }

    convenience init() {
        let storage = NSTextStorage()
        let layout = NSLayoutManager()
        storage.addLayoutManager(layout)
        let container = NSTextContainer(size: NSSize(width: 400, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        container.widthTracksTextView = true
        layout.addTextContainer(container)
        self.init(frame: .zero, textContainer: container)
        isEditable = false
        isSelectable = true
        isRichText = true
        drawsBackground = false
        backgroundColor = .clear
        textContainerInset = .zero
        isVerticallyResizable = false
        isHorizontallyResizable = false
        usesFontPanel = false
        isAutomaticLinkDetectionEnabled = false
        selectedTextAttributes = [.backgroundColor: NT.accent.withAlphaComponent(0.38)]
        linkTextAttributes = [.foregroundColor: NT.link, .cursor: NSCursor.pointingHand]
        setContentHuggingPriority(.defaultLow, for: .horizontal)
    }

    func set(_ s: NSAttributedString, key: String) {
        self.key = key
        heights = [:]
        if zoom != Zoom.shared.factor {
            zoom = Zoom.shared.factor
            copyButtons.forEach { $0.removeFromSuperview() }
            copyButtons = []
            tableTools?.removeFromSuperview()
            tableTools = nil
        }
        codeRanges = []
        tableRanges = []
        hoveredTable = nil
        s.enumerateAttribute(.richCode, in: NSRange(location: 0, length: s.length)) { v, r, _ in if v != nil { codeRanges.append(r) } }
        s.enumerateAttribute(.richTable, in: NSRange(location: 0, length: s.length)) { v, r, _ in if v != nil { tableRanges.append(r) } }
        textStorage?.setAttributedString(s)
        setSelectedRange(NSRange(location: min(selectedRange().location, s.length), length: 0))
        placeButtons()
        updateTrackingAreas()
        invalidateIntrinsicContentSize()
    }

    /// Height for a width (or the natural size when SwiftUI asks for the ideal one).
    func fit(width: CGFloat, natural: Bool) -> CGSize {
        if let h = heights[width] { return h }
        guard let lm = layoutManager, let tc = textContainer else { return .zero }
        let old = tc.size
        tc.size = NSSize(width: width, height: .greatestFiniteMagnitude)
        lm.ensureLayout(for: tc)
        let used = lm.usedRect(for: tc)
        tc.size = old
        let out = CGSize(width: natural ? ceil(used.width) : width, height: ceil(used.height))
        if heights.count > 32 { heights.removeAll() }
        heights[width] = out
        return out
    }

    override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: NSView.noIntrinsicMetric) }

    override func layout() {
        super.layout()
        if let tc = textContainer, tc.size.width != bounds.width {
            tc.size = NSSize(width: bounds.width, height: .greatestFiniteMagnitude)
        }
        placeButtons()
    }

    /// A small icon button drawn in the text, like a code block's copy button.
    static func iconButton(_ symbol: String, _ tip: String, target: AnyObject, action: Selector) -> NSButton {
        let b = NSButton(image: NSImage(systemSymbolName: symbol, accessibilityDescription: tip)!, target: target, action: action)
        b.isBordered = false
        b.contentTintColor = NT.text3
        b.symbolConfiguration = .init(pointSize: 10.5.z, weight: .regular)
        b.toolTip = tip
        return b
    }

    /// A check for a moment where the button was: it did its copy.
    static func flash(_ b: NSButton) {
        guard b.image?.accessibilityDescription != "Copied" else { return }
        let image = b.image, tint = b.contentTintColor
        b.image = NSImage(systemSymbolName: "checkmark", accessibilityDescription: "Copied")
        b.contentTintColor = NT.green
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { b.image = image; b.contentTintColor = tint }
    }

    private func placeButtons() {
        while copyButtons.count > codeRanges.count { copyButtons.removeLast().removeFromSuperview() }
        while copyButtons.count < codeRanges.count {
            let b = Self.iconButton("doc.on.doc", "Copy code", target: self, action: #selector(copyCode(_:)))
            addSubview(b)
            copyButtons.append(b)
        }
        guard let lm = layoutManager, let tc = textContainer else { return }
        let was = copyButtons.map(\.frame)
        for (i, r) in codeRanges.enumerated() where r.location + r.length <= (textStorage?.length ?? 0) {
            let g = lm.glyphRange(forCharacterRange: NSRange(location: r.location, length: min(1, r.length)), actualCharacterRange: nil)
            let rect = lm.boundingRect(forGlyphRange: g, in: tc)
            copyButtons[i].tag = i
            copyButtons[i].frame = NSRect(x: bounds.width - 30.z, y: rect.minY - 2.z, width: 22.z, height: 18.z)
        }
        tableRects = tableRanges.map(tableRect)
        placeTableTools()
        if copyButtons.map(\.frame) != was { window?.invalidateCursorRects(for: self) }
    }

    /// Where a table is drawn: the union of its cells.
    private func tableRect(_ r: NSRange) -> NSRect {
        guard let lm = layoutManager, r.location + r.length <= (textStorage?.length ?? 0) else { return .zero }
        lm.ensureLayout(forCharacterRange: r)
        var out = NSRect.null
        forEachCell(r) { cell, para, _ in out = out.union(lm.boundsRect(for: cell, glyphRange: lm.glyphRange(forCharacterRange: para, actualCharacterRange: nil))) }
        return out.isNull ? .zero : out.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
    }

    /// Each cell of a table (one paragraph each), with its text.
    private func forEachCell(_ r: NSRange, _ body: (NSTextTableBlock, NSRange, String) -> Void) {
        guard let s = textStorage else { return }
        let text = s.string as NSString
        var at = r.location
        while at < NSMaxRange(r) {
            let para = text.paragraphRange(for: NSRange(location: at, length: 0))
            if let cell = (s.attribute(.paragraphStyle, at: at, effectiveRange: nil) as? NSParagraphStyle)?.textBlocks.first as? NSTextTableBlock {
                body(cell, para, text.substring(with: para).trimmingCharacters(in: .whitespacesAndNewlines))
            }
            at = NSMaxRange(para)
        }
    }

    private func placeTableTools() {
        guard let i = hoveredTable, tableRects.indices.contains(i), tableRects[i].width > TableTools.size.width else {
            if tableTools?.isHidden == false { tableTools?.isHidden = true; window?.invalidateCursorRects(for: self) }
            return
        }
        let tools = tableTools ?? {
            let t = TableTools(copy: Self.iconButton("doc.on.doc", "Copy table", target: self, action: #selector(copyTable(_:))),
                               image: Self.iconButton("photo", "Copy as image", target: self, action: #selector(copyTableImage(_:))))
            addSubview(t)
            tableTools = t
            return t
        }()
        tools.frame = toolsFrame(i)
        tools.isHidden = false
        window?.invalidateCursorRects(for: self)
    }

    /// Just above the table's top right when no text is there (a short lead-in
    /// line), else inside its header row's right end.
    private func toolsFrame(_ i: Int) -> NSRect {
        let r = tableRects[i], size = TableTools.size
        let above = NSRect(x: r.maxX - size.width, y: r.minY - size.height - 3.z, width: size.width, height: size.height)
        if above.minY >= 0, !hasText(in: above) { return above }
        var header = r.height
        forEachCell(NSRange(location: tableRanges[i].location, length: 1)) { cell, para, _ in
            if let lm = layoutManager { header = lm.boundsRect(for: cell, glyphRange: lm.glyphRange(forCharacterRange: para, actualCharacterRange: nil)).height }
        }
        return NSRect(x: r.maxX - size.width - 4.z, y: r.minY + max(0, (header - size.height) / 2), width: size.width, height: size.height)
    }

    private func hasText(in rect: NSRect) -> Bool {
        guard let lm = layoutManager, let tc = textContainer else { return false }
        let local = rect.offsetBy(dx: -textContainerOrigin.x, dy: -textContainerOrigin.y)
        var hit = false
        lm.enumerateLineFragments(forGlyphRange: lm.glyphRange(forBoundingRect: local, in: tc)) { _, used, _, _, stop in
            if used.intersects(local) { hit = true; stop.pointee = true }
        }
        return hit
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverArea { removeTrackingArea(hoverArea) }
        hoverArea = tableRanges.isEmpty ? nil : NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .activeInKeyWindow, .inVisibleRect], owner: self)
        if let hoverArea { addTrackingArea(hoverArea) }
    }

    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        guard !tableRanges.isEmpty else { return }
        let p = convert(event.locationInWindow, from: nil)
        // Its icons may sit just above it: on the way up to them it stays hovered.
        if let i = hoveredTable, let t = tableTools, !t.isHidden, tableRects.indices.contains(i), tableRects[i].union(t.frame).contains(p) { return }
        hoveredTable = tableRects.firstIndex { $0.contains(p) }
    }

    override func mouseExited(with event: NSEvent) {
        if event.trackingArea === hoverArea { hoveredTable = nil } else { super.mouseExited(with: event) }
    }

    /// NSTextView's own cursor area is the same scroll-view-wide one as its
    /// cursor rect: it sets the I-beam only over its text, off the buttons.
    override func cursorUpdate(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        if bounds.contains(p), !holes.contains(where: { $0.contains(p) }) { super.cursorUpdate(with: event) }
    }

    /// Markdown rows for a prompt, and the cells as tab-separated text for a spreadsheet.
    @objc private func copyTable(_ sender: NSButton) {
        guard let i = hoveredTable, tableRanges.indices.contains(i), let s = textStorage else { return }
        let r = tableRanges[i]
        var rows: [Int: [Int: String]] = [:]
        forEachCell(r) { cell, _, text in rows[cell.startingRow, default: [:]][cell.startingColumn] = text }
        let tsv = rows.keys.sorted().map { k in
            let row = rows[k] ?? [:]
            return (0...(row.keys.max() ?? 0)).map { (row[$0] ?? "").replacingOccurrences(of: "\t", with: " ") }.joined(separator: "\t")
        }.joined(separator: "\n")
        let markdown = s.attribute(.richTable, at: r.location, effectiveRange: nil) as? String ?? ""
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(markdown, forType: .string)
        pb.setString(tsv, forType: .tabularText)
        Self.flash(sender)
    }

    /// The table as drawn, on the chat's own surface, at 2x.
    @objc private func copyTableImage(_ sender: NSButton) {
        guard let i = hoveredTable, tableRanges.indices.contains(i), let s = textStorage else { return }
        var r = tableRanges[i]
        if r.length > 1, (s.string as NSString).character(at: NSMaxRange(r) - 1) == 10 { r.length -= 1 }
        let pad: CGFloat = 16
        let text = RichTextView()
        text.set(s.attributedSubstring(from: r), key: "")
        let height = text.fit(width: bounds.width, natural: false).height
        text.frame = NSRect(x: pad, y: pad, width: bounds.width, height: height)
        let back = Backdrop(frame: NSRect(x: 0, y: 0, width: bounds.width + 2 * pad, height: height + 2 * pad))
        back.appearance = effectiveAppearance
        back.addSubview(text)
        text.layoutSubtreeIfNeeded()
        let table = text.tableRect(NSRange(location: 0, length: text.textStorage?.length ?? 0))
        let crop = NSRect(x: table.minX, y: table.minY, width: table.width + 2 * pad, height: table.height + 2 * pad).integral.intersection(back.bounds)
        guard !crop.isEmpty, let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(crop.width * 2), pixelsHigh: Int(crop.height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return }
        rep.size = crop.size
        back.effectiveAppearance.performAsCurrentDrawingAppearance { back.cacheDisplay(in: crop, to: rep) }
        guard let png = rep.representation(using: .png, properties: [:]) else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setData(png, forType: .png)
        if let tiff = rep.tiffRepresentation { pb.setData(tiff, forType: .tiff) }
        Self.flash(sender)
    }

    @objc private func copyCode(_ sender: NSButton) {
        guard codeRanges.indices.contains(sender.tag), let s = textStorage else { return }
        let code = (s.string as NSString).substring(with: codeRanges[sender.tag])
        // The first line of a fenced block is its language label.
        let body = s.attribute(.richCodeLabel, at: codeRanges[sender.tag].location, effectiveRange: nil) != nil
            ? code.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).dropFirst().joined()
            : code
        copyToPasteboard(body)
        Self.flash(sender)
    }

    // Scrolling over the text scrolls the transcript, not nothing.
    override func scrollWheel(with event: NSEvent) { nextResponder?.scrollWheel(with: event) ?? super.scrollWheel(with: event) }

    /// A guide page's link opens it in Settings › Docs; the rest open as usual.
    override func clicked(onLink link: Any, at charIndex: Int) {
        guard let u = link as? URL, u.scheme == Guide.scheme else { return super.clicked(onLink: link, at: charIndex) }
        NotificationCenter.default.post(name: .richDocLink, object: String(u.absoluteString.dropFirst(Guide.scheme.count + 1)))
    }

    /// The selection as plain text with the renderer's list markers as Markdown,
    /// ready to paste into a prompt: what Copy and Quote in Reply take. Tool
    /// output and code keep their own tabs.
    var selectionMarkdown: String? {
        let sel = selectedRange()
        guard sel.length > 0, let s = textStorage else { return nil }
        let out = NSMutableString(string: (s.string as NSString).substring(with: sel))
        // Each marker's Markdown is as long as the marker, so offsets hold for the table rows below.
        s.enumerateAttribute(.richMarker, in: sel) { v, r, _ in
            guard let md = v as? NSString else { return }
            var full = NSRange()
            _ = s.attribute(.richMarker, at: r.location, longestEffectiveRange: &full, in: NSRange(location: 0, length: s.length))
            out.replaceCharacters(in: NSRange(location: r.location - sel.location, length: r.length), with: md.substring(with: NSRange(location: r.location - full.location, length: r.length)))
        }
        return RichTextView.tableRows(out as String, in: s, at: sel.location)
    }

    override func copy(_ sender: Any?) {
        if let t = selectionMarkdown { copyToPasteboard(t) }
    }

    /// NSTextView claims its I-beam over the whole visible area of the scroll
    /// view it's in (a transcript's), not just its own text, so the cursor over
    /// the buttons beside it was an I-beam too. Each rect keeps to the text and
    /// off the buttons over it (the selection chip, code and table icons),
    /// which get a pointing hand.
    override func addCursorRect(_ rect: NSRect, cursor object: NSCursor) {
        var pieces = [rect.intersection(bounds)]
        for hole in holes { pieces = pieces.flatMap { Self.cut($0, hole) } }
        for p in pieces where !p.isEmpty { super.addCursorRect(p, cursor: object) }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        let tools = tableTools.flatMap { $0.isHidden ? nil : $0 }
        for b in copyButtons + (tools?.buttons ?? []) { super.addCursorRect(b.convert(b.bounds, to: self).intersection(bounds), cursor: .pointingHand) }
    }

    private var holes: [NSRect] {
        var out = copyButtons.map(\.frame)
        if let chip = transcript?.hole(in: self) { out.append(chip) }
        if let t = tableTools, !t.isHidden { out.append(t.frame) }
        return out
    }

    /// What's left of `r` around `hole`: up to four rects.
    static func cut(_ r: NSRect, _ hole: NSRect) -> [NSRect] {
        let h = hole.intersection(r)
        guard !h.isEmpty else { return [r] }
        return [NSRect(x: r.minX, y: r.minY, width: r.width, height: h.minY - r.minY),
                NSRect(x: r.minX, y: h.maxY, width: r.width, height: r.maxY - h.maxY),
                NSRect(x: r.minX, y: h.minY, width: h.minX - r.minX, height: h.height),
                NSRect(x: h.maxX, y: h.minY, width: r.maxX - h.maxX, height: h.height)].filter { $0.width > 0 && $0.height > 0 }
    }

    override func setSelectedRanges(_ ranges: [NSValue], affinity: NSSelectionAffinity, stillSelecting: Bool) {
        super.setSelectedRanges(ranges, affinity: affinity, stillSelecting: stillSelecting)
        transcript?.changed(self, settled: !stillSelecting)
    }

    /// The cursor gone to a composer (or any editor) takes the button with it.
    override func resignFirstResponder() -> Bool {
        guard super.resignFirstResponder() else { return false }
        DispatchQueue.main.async { [weak self] in
            guard let self, (self.window?.firstResponder as? NSTextView)?.isEditable == true else { return }
            self.transcript?.drop(self)
        }
        return true
    }

    /// The selection's first and last line fragments, in this view's coordinates.
    func selectionLines() -> (top: NSRect, bottom: NSRect)? {
        guard let lm = layoutManager, let tc = textContainer, selectedRange().length > 0 else { return nil }
        let glyphs = lm.glyphRange(forCharacterRange: selectedRange(), actualCharacterRange: nil)
        var top: NSRect?, bottom: NSRect?
        lm.enumerateEnclosingRects(forGlyphRange: glyphs, withinSelectedGlyphRange: glyphs, in: tc) { r, _ in
            if top.map({ r.minY < $0.minY }) ?? true { top = r }
            if bottom.map({ r.maxY > $0.maxY }) ?? true { bottom = r }
        }
        let o = textContainerOrigin
        guard let top, let bottom else { return nil }
        return (top.offsetBy(dx: o.x, dy: o.y), bottom.offsetBy(dx: o.x, dy: o.y))
    }

    /// Table cells in a copied span (one paragraph each) joined back into `| a | b |` rows.
    static func tableRows(_ text: String, in storage: NSTextStorage?, at start: Int) -> String {
        guard let storage, storage.length > 0 else { return text }
        var out = "", row: [String] = [], lastRow = -1, offset = 0
        func endRow() {
            guard !row.isEmpty else { return }
            out += "| " + row.joined(separator: " | ") + " |\n"
            if lastRow == 0 { out += "|" + String(repeating: " --- |", count: row.count) + "\n" }
            row = []
        }
        for line in text.components(separatedBy: "\n") {
            let at = min(start + offset, storage.length - 1)
            offset += (line as NSString).length + 1
            let cell = (storage.attribute(.paragraphStyle, at: at, effectiveRange: nil) as? NSParagraphStyle)?.textBlocks.first as? NSTextTableBlock
            guard let cell, storage.attribute(.richTable, at: at, effectiveRange: nil) != nil else {
                endRow(); lastRow = -1
                out += line + "\n"
                continue
            }
            if cell.startingRow != lastRow { endRow(); lastRow = cell.startingRow }
            row.append(line.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "|", with: "\\|"))
        }
        endRow()
        return text.hasSuffix("\n") ? out : String(out.dropLast())
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        let menu = super.menu(for: event) ?? NSMenu()
        // Keep the useful system items, drop the editing ones a read-only view can't use.
        for item in menu.items where [#selector(cut(_:)), #selector(paste(_:))].contains(item.action) { menu.removeItem(item) }
        if selectedRange().length > 0 {
            let quote = NSMenuItem(title: "Quote in Reply", action: #selector(quoteSelection), keyEquivalent: "l")
            quote.keyEquivalentModifierMask = .command
            quote.image = NSImage(systemSymbolName: "text.quote", accessibilityDescription: nil)
            quote.target = self
            menu.insertItem(quote, at: 0)
            menu.insertItem(.separator(), at: 1)
        }
        return menu
    }

    /// Into the composer of the chat this text is in (a pane's, the panel's),
    /// else the open chat's.
    @objc func quoteSelection() {
        guard let s = selectionMarkdown else { return }
        NotificationCenter.default.post(name: .richQuote, object: s, userInfo: transcript.map { ["run": $0.runId] })
    }
}

// MARK: - The selection chip

/// A transcript's selected text and where it sits, for the chip floated beside
/// it (`SelectionChip`: Quote in reply, Copy). The transcript holds one in its
/// non-publishing `NavHolder`, so a selection redraws only the chip; its text
/// views find it in the environment.
@MainActor final class TranscriptSelection: ObservableObject {
    struct Spot: Equatable {
        /// As Copy takes it (`selectionMarkdown`).
        let text: String
        /// The first and last selected line, in the transcript's coordinates,
        /// and the transcript's size: the chip sits above the first, else below the last.
        let top: CGRect
        let bottom: CGRect
        let bounds: CGSize

        func origin(_ size: CGSize) -> CGPoint {
            let gap: CGFloat = 6, edge: CGFloat = 8
            let above = top.minY - gap - size.height >= edge
            let line = above ? top : bottom
            let y = above ? top.minY - gap - size.height : bottom.maxY + gap
            return CGPoint(x: min(max(line.midX - size.width / 2, edge), bounds.width - size.width - edge),
                           y: min(max(y, edge), bounds.height - size.height - edge))
        }
    }

    @Published private(set) var spot: Spot?
    var runId = ""
    /// The chip's frame while it shows, in the transcript's coordinates: the
    /// transcript's text views keep their I-beam off it.
    var chip: CGRect = .zero {
        didSet { if chip != oldValue { texts.allObjects.forEach { $0.window?.invalidateCursorRects(for: $0) } } }
    }
    let texts = NSHashTable<RichTextView>.weakObjects()
    static let space = "selection"
    /// The transcript's frame as an NSView (`SelectionAnchor`), to place a selection in.
    weak var anchor: NSView?
    private weak var view: RichTextView?

    /// A drag still selecting hides it; a settled selection shows it there,
    /// and that selection going away hides it.
    func changed(_ v: RichTextView, settled: Bool) {
        guard settled else { return hide() }
        guard let text = v.selectionMarkdown, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let anchor, v.window != nil, v.window === anchor.window, let lines = v.selectionLines() else { return drop(v) }
        view = v
        let s = Spot(text: text, top: anchor.convert(lines.top, from: v), bottom: anchor.convert(lines.bottom, from: v), bounds: anchor.bounds.size)
        if spot != s { spot = s }
    }

    func drop(_ v: RichTextView) { if view === v { hide() } }

    /// The transcript's content changed size (a step unfolded, a reply
    /// streamed): the chip follows its text.
    func refresh() { if let view { changed(view, settled: true) } }

    func hide() {
        view = nil
        chip = .zero
        if spot != nil { spot = nil }
    }

    /// The chip's frame in `v`'s coordinates, while it shows.
    func hole(in v: NSView) -> NSRect? {
        guard spot != nil, !chip.isEmpty, let anchor else { return nil }
        return v.convert(chip, from: anchor)
    }
}

private struct TranscriptSelectionKey: EnvironmentKey { static let defaultValue: TranscriptSelection? = nil }
extension EnvironmentValues {
    var transcriptSelection: TranscriptSelection? {
        get { self[TranscriptSelectionKey.self] }
        set { self[TranscriptSelectionKey.self] = newValue }
    }
}

/// The transcript's frame as a flipped NSView behind it, so a selection's
/// rect converts into SwiftUI's top-left coordinates exactly.
struct SelectionAnchor: NSViewRepresentable {
    let selection: TranscriptSelection

    func makeNSView(context: Context) -> NSView { AnchorView() }
    func updateNSView(_ v: NSView, context: Context) { selection.anchor = v }

    private final class AnchorView: NSView {
        override var isFlipped: Bool { true }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}

/// Over a transcript, by the selected text: Quote in reply (into that chat's
/// composer) and Copy, for the selection only. Gone once the selection is, or on a scroll.
struct SelectionChip: View {
    @Environment(AppModel.self) var model
    @ObservedObject var selection: TranscriptSelection
    @StateObject private var copied = Box(false)

    var body: some View {
        // The clear layer spans the transcript (taking no clicks), so the
        // chip's guides place it in the transcript's coordinates.
        ZStack(alignment: .topLeading) {
            Color.clear.allowsHitTesting(false)
            if let s = selection.spot {
                chip(s)
                    .alignmentGuide(.leading) { d in -s.origin(CGSize(width: d.width, height: d.height)).x }
                    .alignmentGuide(.top) { d in -s.origin(CGSize(width: d.width, height: d.height)).y }
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(TranscriptSelection.space)) } action: { f in
                        selection.chip = selection.spot == nil ? .zero : f
                    }
                    .transition(.opacity.combined(with: .scale(scale: 0.92)))
            }
        }
        .coordinateSpace(.named(TranscriptSelection.space))
        .animation(M.pop, value: selection.spot)
    }

    func chip(_ s: TranscriptSelection.Spot) -> some View {
        let shape = RoundedRectangle(cornerRadius: B.radius(B.small) + 2, style: .continuous)
        return HStack(spacing: 0) {
            IconButton(icon: "text.quote", size: B.small) {
                model.quoteIntoComposer(s.text, into: selection.runId)
                selection.hide()
            }
            .background(HandCursor())
            .tooltip("Quote in reply")
            IconButton(icon: copied.v ? "checkmark" : "doc.on.doc", size: B.small, tint: copied.v ? T.green : nil) {
                copyToPasteboard(s.text)
                withAnimation(M.pop) { copied.v = true }
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { withAnimation(M.hover) { copied.v = false } }
            }
            .background(HandCursor())
            .tooltip("Copy")
        }
        .padding(2.z)
        .background(T.raised, in: shape)
        .overlay(shape.stroke(T.rim, lineWidth: 1))
        .shadow(color: T.shade.opacity(0.35), radius: 8, y: 3)
        .fixedSize()
    }
}

/// A pointing hand over the view: a cursor rect on an NSView behind it, so
/// clicks still reach the control.
struct HandCursor: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { HandView() }
    func updateNSView(_ v: NSView, context: Context) {}

    private final class HandView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
        override func setFrameSize(_ newSize: NSSize) { super.setFrameSize(newSize); window?.invalidateCursorRects(for: self) }
        override func setFrameOrigin(_ newOrigin: NSPoint) { super.setFrameOrigin(newOrigin); window?.invalidateCursorRects(for: self) }
    }
}

/// A hovered table's icons, Copy table and Copy as image, on a patch of the
/// header's shade so they read over its text.
final class TableTools: NSView {
    static var size: NSSize { NSSize(width: 48.z, height: 22.z) }
    let buttons: [NSButton]

    init(copy: NSButton, image: NSButton) {
        buttons = [copy, image]
        super.init(frame: NSRect(origin: .zero, size: Self.size))
        for (i, b) in buttons.enumerated() {
            b.frame = NSRect(x: 3.z + CGFloat(i) * 21.z, y: 2.z, width: 21.z, height: 18.z)
            addSubview(b)
        }
    }

    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 5.z, yRadius: 5.z)
        NT.codeBg.setFill(); path.fill()
        NT.line.setStroke(); path.lineWidth = 1; path.stroke()
    }
}

/// The surface behind a table copied as an image: the chat's own, in its appearance.
final class Backdrop: NSView {
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) { NT.panel.setFill(); dirtyRect.fill() }
}

extension Notification.Name {
    static let richQuote = Notification.Name("bridge.richQuote")
}

extension NSAttributedString.Key {
    static let richCode = NSAttributedString.Key("bridge.code")
    static let richCodeLabel = NSAttributedString.Key("bridge.codeLabel")
    /// A Markdown table's cells, so Copy puts its rows back as `| a | b |`; its
    /// value is the table's Markdown, for Copy table.
    static let richTable = NSAttributedString.Key("bridge.table")
    /// A list item's marker (`•\t`, `1.\t`), its value the Markdown for it (`- `, `1. `), as long as the marker.
    static let richMarker = NSAttributedString.Key("bridge.marker")
    /// A heading's `#` marker in the Markdown editor: kept in the text, never drawn.
    static let mdHidden = NSAttributedString.Key("bridge.mdHidden")
}

// MARK: - Blocks that draw their own background

/// A fenced code block, a quote's bar or a diff line: TextKit draws block
/// backgrounds square, so this one draws its own.
final class RichBlock: NSTextBlock {
    enum Style { case code, quote, band(NSColor) }
    let style: Style

    init(_ style: Style) {
        self.style = style
        super.init()
        switch style {
        case .code:
            setWidth(12, type: .absoluteValueType, for: .padding)
            setWidth(9, type: .absoluteValueType, for: .padding, edge: .minY)
            setWidth(10, type: .absoluteValueType, for: .padding, edge: .maxY)
            setWidth(2, type: .absoluteValueType, for: .margin, edge: .minY)
            setWidth(2, type: .absoluteValueType, for: .margin, edge: .maxY)
        case .quote:
            setWidth(12, type: .absoluteValueType, for: .padding, edge: .minX)
        case .band:
            setWidth(8, type: .absoluteValueType, for: .padding, edge: .minX)
            setWidth(8, type: .absoluteValueType, for: .padding, edge: .maxX)
            setWidth(1, type: .absoluteValueType, for: .padding, edge: .minY)
            setWidth(1, type: .absoluteValueType, for: .padding, edge: .maxY)
        }
        setContentWidth(100, type: .percentageValueType)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func drawBackground(withFrame frame: NSRect, in view: NSView?, characterRange: NSRange, layoutManager: NSLayoutManager) {
        let r = frame.insetBy(dx: 0, dy: 0)
        (view?.effectiveAppearance ?? NSApp.effectiveAppearance).performAsCurrentDrawingAppearance {
            switch style {
            case .code:
                let box = NSRect(x: r.minX, y: r.minY + 2.z, width: r.width, height: r.height - 4.z)
                let path = NSBezierPath(roundedRect: box.insetBy(dx: 0.5, dy: 0.5), xRadius: 7.z, yRadius: 7.z)
                NT.codeBg.setFill(); path.fill()
                NT.line.setStroke(); path.lineWidth = 1; path.stroke()
            case .quote:
                NT.line.setFill()
                NSBezierPath(roundedRect: NSRect(x: r.minX, y: r.minY + 1, width: 2.5.z, height: r.height - 2), xRadius: 1.25.z, yRadius: 1.25.z).fill()
            case .band(let c):
                c.setFill(); NSBezierPath(rect: r).fill()
            }
        }
    }
}

/// Equal only to itself: TextKit merges cells of equal-looking tables, so two
/// tables in a row would otherwise lay out as one.
final class RichTable: NSTextTable {
    override func isEqual(_ object: Any?) -> Bool { self === object as AnyObject? }
    override var hash: Int { ObjectIdentifier(self).hashValue }
}

/// A table cell: hairline borders and a shaded header row, drawn in the view's
/// appearance so both follow light and dark.
final class RichCell: NSTextTableBlock {
    let header: Bool

    init(table: NSTextTable, row: Int, column: Int, header: Bool) {
        self.header = header
        super.init(table: table, startingRow: row, rowSpan: 1, startingColumn: column, columnSpan: 1)
        setWidth(1, type: .absoluteValueType, for: .border)
        setWidth(10, type: .absoluteValueType, for: .padding, edge: .minX)
        setWidth(10, type: .absoluteValueType, for: .padding, edge: .maxX)
        setWidth(5, type: .absoluteValueType, for: .padding, edge: .minY)
        setWidth(5, type: .absoluteValueType, for: .padding, edge: .maxY)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func drawBackground(withFrame frame: NSRect, in view: NSView?, characterRange: NSRange, layoutManager: NSLayoutManager) {
        let box = frame
        (view?.effectiveAppearance ?? NSApp.effectiveAppearance).performAsCurrentDrawingAppearance {
            if header { NT.codeBg.setFill(); NSBezierPath(rect: box).fill() }
            // Right and bottom hairlines per cell; the first row and column add the outer top and left.
            NT.line.setFill()
            var lines = [NSRect(x: box.maxX - 1, y: box.minY, width: 1, height: box.height), NSRect(x: box.minX, y: box.maxY - 1, width: box.width, height: 1)]
            if startingColumn == 0 { lines.append(NSRect(x: box.minX, y: box.minY, width: 1, height: box.height)) }
            if startingRow == 0 { lines.append(NSRect(x: box.minX, y: box.minY, width: box.width, height: 1)) }
            lines.forEach { NSBezierPath(rect: $0).fill() }
        }
    }
}

// MARK: - Markdown to an attributed string

enum RichMarkdown {
    static func font(_ size: CGFloat, _ weight: NSFont.Weight = .regular) -> NSFont { .systemFont(ofSize: size, weight: weight) }
    static func mono(_ size: CGFloat) -> NSFont { .monospacedSystemFont(ofSize: size, weight: .regular) }

    static func render(_ text: String, size: CGFloat, color: NSColor) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let blocks = MarkdownText.parse(text)
        let wide = blocks.contains { if case .numbered(let n, _) = $0 { return n.count > 2 }; return false }
        for (i, b) in blocks.enumerated() {
            let gap: CGFloat = size >= 13 ? 9 : 7
            let piece: NSAttributedString
            switch b {
            case .para(let s):
                piece = inline(s, size: size, color: color, style: para(gap: gap))
            case .heading(let level, let s):
                let p = para(gap: gap - 3)
                p.paragraphSpacingBefore = i == 0 ? 0 : 7
                piece = inline(s, size: level == 1 ? size + 5 : level == 2 ? size + 3 : size + 1, color: NT.text, style: p, weight: .semibold)
            case .bullet(let s, let depth):
                let indent = CGFloat(depth) * 18
                let p = para(gap: nextIsList(blocks, i) ? 4 : gap, indent: indent, marker: 16)
                let line = NSMutableAttributedString(string: "•\t", attributes: [.font: font(size, .bold), .foregroundColor: NT.text3, .paragraphStyle: p, .richMarker: "- "])
                line.append(inline(s, size: size, color: color, style: p))
                piece = line
            case .numbered(let n, let s):
                let p = para(gap: nextIsList(blocks, i) ? 4 : gap, marker: wide ? 28 : 22)
                let line = NSMutableAttributedString(string: "\(n)\t", attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: size, weight: .regular), .foregroundColor: NT.text3, .paragraphStyle: p, .richMarker: "\(n) "])
                line.append(inline(s, size: size, color: color, style: p))
                piece = line
            case .quote(let s):
                let p = para(gap: gap)
                p.textBlocks = [RichBlock(.quote)]
                piece = inline(s, size: size, color: NT.text2, style: p)
            case .code(let lang, let s):
                let block = RichBlock(.code)
                block.setWidth(gap + 4, type: .absoluteValueType, for: .margin, edge: .maxY)
                let p = NSMutableParagraphStyle()
                p.textBlocks = [block]
                p.lineSpacing = 2.5
                let code = NSMutableAttributedString()
                if !lang.isEmpty {
                    let lp = p.mutableCopy() as! NSMutableParagraphStyle
                    lp.paragraphSpacing = 6
                    code.append(NSAttributedString(string: lang + "\n", attributes: [.font: font(10.5, .medium), .foregroundColor: NT.text3, .paragraphStyle: lp, .richCodeLabel: true]))
                }
                code.append(NSAttributedString(string: s.isEmpty ? " " : s, attributes: [.font: mono(size - 1.5), .foregroundColor: NT.text, .paragraphStyle: p]))
                code.addAttribute(.richCode, value: true, range: NSRange(location: 0, length: code.length))
                piece = code
            case .table(let header, let align, let rows):
                piece = table(header, align, rows, size: size, color: color, gap: gap, spaced: i < blocks.count - 1)
            case .rule:
                let p = para(gap: gap)
                let band = RichBlock(.band(NT.line))
                band.setWidth(0, type: .absoluteValueType, for: .padding)
                band.setWidth(4, type: .absoluteValueType, for: .margin, edge: .minY)
                band.setValue(1, type: .absoluteValueType, for: .height)
                band.setValue(1, type: .absoluteValueType, for: .maximumHeight)
                p.textBlocks = [band]
                p.maximumLineHeight = 1
                piece = NSAttributedString(string: " ", attributes: [.font: font(1), .paragraphStyle: p])
            }
            if out.length > 0 {
                // A paragraph's terminator carries its paragraph's style.
                let prev = out.attributes(at: out.length - 1, effectiveRange: nil).filter { $0.key == .paragraphStyle || $0.key == .font }
                out.append(NSAttributedString(string: "\n", attributes: prev))
            }
            out.append(piece)
        }
        return out
    }

    /// A GFM table as a TextKit table: one paragraph per cell, columns sized to
    /// their content and wrapped to fit the column the text sits in.
    static func table(_ header: [String], _ align: [NSTextAlignment], _ rows: [[String]], size: CGFloat, color: NSColor, gap: CGFloat, spaced: Bool) -> NSAttributedString {
        let table = RichTable()
        table.numberOfColumns = header.count
        table.collapsesBorders = true
        table.hidesEmptyCells = false
        let out = NSMutableAttributedString()
        for (r, row) in ([header] + rows).enumerated() {
            for (c, cell) in row.enumerated() {
                let block = RichCell(table: table, row: r, column: c, header: r == 0)
                let p = NSMutableParagraphStyle()
                p.textBlocks = [block]
                p.lineSpacing = 2
                p.alignment = align[c]
                if out.length > 0 { out.append(NSAttributedString(string: "\n", attributes: out.attributes(at: out.length - 1, effectiveRange: nil))) }
                out.append(inline(cell.isEmpty ? " " : cell, size: size - 0.5, color: r == 0 ? NT.text : color, style: p, weight: r == 0 ? .semibold : .regular))
            }
        }
        let row = { (cells: [String]) in "| " + cells.map { $0.replacingOccurrences(of: "|", with: "\\|") }.joined(separator: " | ") + " |" }
        let marks = "| " + align.map { $0 == .center ? ":---:" : $0 == .right ? "---:" : "---" }.joined(separator: " | ") + " |"
        let source = ([row(header), marks] + rows.map(row)).joined(separator: "\n")
        out.addAttribute(.richTable, value: source, range: NSRange(location: 0, length: out.length))
        guard spaced else { return out }
        // Table and cell margins aren't laid out, so an empty line keeps the next block off it.
        let p = NSMutableParagraphStyle()
        p.minimumLineHeight = gap
        p.maximumLineHeight = gap
        out.append(NSAttributedString(string: "\n", attributes: out.attributes(at: out.length - 1, effectiveRange: nil)))
        out.append(NSAttributedString(string: " ", attributes: [.font: font(1), .paragraphStyle: p]))
        return out
    }

    static func nextIsList(_ blocks: [MarkdownText.Block], _ i: Int) -> Bool {
        guard blocks.indices.contains(i + 1) else { return false }
        switch blocks[i + 1] { case .bullet, .numbered: return true; default: return false }
    }

    static func para(gap: CGFloat, indent: CGFloat = 0, marker: CGFloat = 0) -> NSMutableParagraphStyle {
        let p = NSMutableParagraphStyle()
        p.lineSpacing = 3
        p.paragraphSpacing = gap
        if marker > 0 {
            p.firstLineHeadIndent = indent
            p.headIndent = indent + marker
            p.tabStops = [NSTextTab(textAlignment: .left, location: indent + marker)]
        }
        return p
    }

    /// Inline Markdown (bold, italic, code, links, strikethrough) through Foundation's parser.
    static func inline(_ s: String, size: CGFloat, color: NSColor, style: NSParagraphStyle, weight: NSFont.Weight = .regular) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let parsed = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        for run in parsed.runs {
            let piece = String(parsed[run.range].characters)
            let intent = run.inlinePresentationIntent ?? []
            var attrs: [NSAttributedString.Key: Any] = [.foregroundColor: color, .paragraphStyle: style]
            var f = font(size, intent.contains(.stronglyEmphasized) ? .semibold : weight)
            if intent.contains(.emphasized) { f = NSFontManager.shared.convert(f, toHaveTrait: .italicFontMask) }
            if intent.contains(.code) {
                f = mono(size - 1)
                attrs[.backgroundColor] = NT.selected
                attrs[.foregroundColor] = NT.text
            }
            if intent.contains(.strikethrough) { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let link = run.link, isWebLink(link) || link.scheme == Guide.scheme { attrs[.link] = link }
            attrs[.font] = f
            out.append(NSAttributedString(string: piece, attributes: attrs))
        }
        return out
    }
}

// MARK: - Live Markdown editor

/// Markdown source styled while it is edited — one surface, no preview tab.
/// The storage always holds the raw source (what you type is what saves),
/// and every edit re-applies block and inline attributes over it: a heading
/// reads big with its `#` marker hidden (`MarkdownEditView` keeps the caret
/// out of it), a fence sits in a code box and the `*`/`>` markers stay put
/// but dimmed. Settings › Rules edits the common rules with it.
struct MarkdownEditor: NSViewRepresentable {
    @Binding var text: String
    var enabled = true
    var size: CGFloat = 13

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        let tv = MarkdownEditView()
        tv.delegate = context.coordinator
        tv.textStorage?.delegate = context.coordinator
        tv.typingAttributes = RichZoom.scaled(MarkdownStyle.base(size), Zoom.shared.factor)
        scroll.documentView = tv
        scroll.hasVerticalScroller = true
        scroll.drawsBackground = false
        context.coordinator.view = tv
        context.coordinator.set(text)
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let tv = scroll.documentView as? NSTextView else { return }
        tv.isEditable = enabled
        if tv.string != text { context.coordinator.set(text) }
    }

    final class Coordinator: NSObject, NSTextViewDelegate, NSTextStorageDelegate {
        var parent: MarkdownEditor
        weak var view: MarkdownEditView?
        private var styling = false
        private var syncing = false
        /// The paragraphs an edit touched: their headings' markers may have
        /// come or gone, so their glyphs are made again once it's done.
        private var touched: NSRange?

        init(_ parent: MarkdownEditor) {
            self.parent = parent
            super.init()
            NotificationCenter.default.addObserver(self, selector: #selector(zoomed), name: Zoom.changed, object: nil)
        }

        /// The whole text styled again at the new zoom.
        @objc func zoomed() {
            guard let tv = view, let ts = tv.textStorage else { return }
            styling = true
            style(ts)
            styling = false
            tv.typingAttributes = RichZoom.scaled(MarkdownStyle.base(parent.size), Zoom.shared.factor)
            tv.textContainerInset = MarkdownEditView.inset
        }

        private func style(_ ts: NSTextStorage) {
            MarkdownStyle.apply(ts, size: parent.size)
            RichZoom.scale(ts, Zoom.shared.factor)
        }

        /// Programmatic replace (load, revert, reset) — kept off the undo stack.
        func set(_ s: String) {
            guard let tv = view, let ts = tv.textStorage else { return }
            syncing = true
            tv.undoManager?.disableUndoRegistration()
            ts.setAttributedString(NSAttributedString(string: s))
            tv.undoManager?.enableUndoRegistration()
            syncing = false
        }

        func textStorage(_ ts: NSTextStorage, didProcessEditing editedMask: NSTextStorageEditActions, range: NSRange, changeInLength delta: Int) {
            guard editedMask.contains(.editedCharacters), !styling, view?.hasMarkedText() != true else { return }
            styling = true
            style(ts)
            styling = false
            touched = (ts.string as NSString).paragraphRange(for: NSRange(location: min(range.location, ts.length), length: min(range.length, ts.length - min(range.location, ts.length))))
        }

        func textDidChange(_ note: Notification) {
            guard !syncing, let tv = note.object as? NSTextView else { return }
            if let r = touched, let lm = tv.layoutManager, NSMaxRange(r) <= (tv.textStorage?.length ?? 0) {
                lm.invalidateGlyphs(forCharacterRange: r, changeInLength: 0, actualCharacterRange: nil)
                lm.invalidateLayout(forCharacterRange: r, actualCharacterRange: nil)
            }
            touched = nil
            parent.text = tv.string
        }
    }
}

/// The editor's text view. A heading's marker (`.mdHidden`) has no glyphs:
/// the caret steps over it, typing at a heading's start goes into its text,
/// ↩ there opens a line above it and ⌫ turns it back into a paragraph.
final class MarkdownEditView: NSTextView, NSLayoutManagerDelegate {
    init() {
        let storage = NSTextStorage()
        let layout = NSLayoutManager()
        storage.addLayoutManager(layout)
        let container = NSTextContainer(size: NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        layout.addTextContainer(container)
        super.init(frame: .zero, textContainer: container)
        isVerticallyResizable = true
        isHorizontallyResizable = false
        autoresizingMask = [.width]
        maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        isRichText = true
        drawsBackground = false
        textContainerInset = Self.inset
        isAutomaticQuoteSubstitutionEnabled = false
        isAutomaticDashSubstitutionEnabled = false
        isAutomaticTextReplacementEnabled = false
        isAutomaticDataDetectionEnabled = false
        isAutomaticLinkDetectionEnabled = false
        isAutomaticTextCompletionEnabled = false
        isAutomaticSpellingCorrectionEnabled = false
        isContinuousSpellCheckingEnabled = false
        isGrammarCheckingEnabled = false
        usesFindPanel = true
        allowsUndo = true
        insertionPointColor = NT.text
        selectedTextAttributes = [.backgroundColor: NT.accent.withAlphaComponent(0.38)]
        linkTextAttributes = [.foregroundColor: NT.link, .cursor: NSCursor.pointingHand]
        layout.delegate = self
    }

    required init?(coder: NSCoder) { fatalError() }

    static var inset: NSSize { NSSize(width: 5.z, height: 8.z) }

    override var acceptsFirstResponder: Bool { true }

    func layoutManager(_ lm: NSLayoutManager, shouldGenerateGlyphs glyphs: UnsafePointer<CGGlyph>, properties props: UnsafePointer<NSLayoutManager.GlyphProperty>,
                       characterIndexes chars: UnsafePointer<Int>, font: NSFont, forGlyphRange range: NSRange) -> Int {
        guard let ts = lm.textStorage, (0..<range.length).contains(where: { chars[$0] < ts.length && ts.attribute(.mdHidden, at: chars[$0], effectiveRange: nil) != nil }) else { return 0 }
        let out = UnsafeMutablePointer<NSLayoutManager.GlyphProperty>.allocate(capacity: range.length)
        defer { out.deallocate() }
        for i in 0..<range.length {
            out[i] = chars[i] < ts.length && ts.attribute(.mdHidden, at: chars[i], effectiveRange: nil) != nil ? .null : props[i]
        }
        lm.setGlyphs(glyphs, properties: out, characterIndexes: chars, font: font, forGlyphRange: range)
        return range.length
    }

    /// The hidden heading marker on the line holding `i`.
    func marker(at i: Int) -> NSRange? {
        guard let ts = textStorage, ts.length > 0 else { return nil }
        let line = (ts.string as NSString).lineRange(for: NSRange(location: min(i, ts.length), length: 0))
        var r = NSRange()
        guard line.location < ts.length, ts.attribute(.mdHidden, at: line.location, effectiveRange: &r) != nil else { return nil }
        return r
    }

    /// A caret inside a marker goes to its edge, the way it was heading.
    override func setSelectedRanges(_ ranges: [NSValue], affinity: NSSelectionAffinity, stillSelecting: Bool) {
        let was = selectedRange().location
        let fixed = ranges.map { v -> NSValue in
            let r = v.rangeValue
            guard r.length == 0, let m = marker(at: r.location), r.location > m.location, r.location < NSMaxRange(m) else { return v }
            return NSValue(range: NSRange(location: r.location < was ? m.location : NSMaxRange(m), length: 0))
        }
        super.setSelectedRanges(fixed, affinity: affinity, stillSelecting: stillSelecting)
    }

    override func insertText(_ string: Any, replacementRange: NSRange) {
        let sel = selectedRange()
        if replacementRange.location == NSNotFound, sel.length == 0, let m = marker(at: sel.location), sel.location == m.location {
            setSelectedRange(NSRange(location: NSMaxRange(m), length: 0))
        }
        super.insertText(string, replacementRange: replacementRange)
    }

    override func insertNewline(_ sender: Any?) {
        let sel = selectedRange()
        guard sel.length == 0, let m = marker(at: sel.location), sel.location == m.location || sel.location == NSMaxRange(m) else { return super.insertNewline(sender) }
        setSelectedRange(NSRange(location: m.location, length: 0))
        super.insertNewline(sender)
        setSelectedRange(NSRange(location: NSMaxRange(m) + 1, length: 0))
    }

    override func deleteBackward(_ sender: Any?) {
        let sel = selectedRange()
        guard sel.length == 0, let m = marker(at: sel.location), sel.location == m.location || sel.location == NSMaxRange(m) else { return super.deleteBackward(sender) }
        insertText("", replacementRange: m)
    }
}

/// Attributes over the raw Markdown in an editable storage: base text for
/// everything, then a block pass (headings, lists, quotes, code, rules) and
/// an inline pass (code spans, bold, italic, strike, links, placeholders)
/// per line. Ranges a construct claims are left alone by later constructs.
enum MarkdownStyle {
    static func base(_ size: CGFloat) -> [NSAttributedString.Key: Any] {
        let p = NSMutableParagraphStyle()
        p.lineSpacing = 3
        p.paragraphSpacing = 5
        return [.font: RichMarkdown.font(size), .foregroundColor: NT.text, .paragraphStyle: p]
    }

    private static func rx(_ p: String) -> NSRegularExpression { try! NSRegularExpression(pattern: p) }
    private static let heading = rx(#"^ {0,3}(#{1,6})[ \t]+"#)
    private static let bullet = rx(#"^( *)([-*+])[ \t]+"#)
    private static let numbered = rx(#"^( *)(\d+[.)])[ \t]+"#)
    private static let quote = rx(#"^ {0,3}>[ \t]?"#)
    private static let rule = rx(#"^ {0,3}(-{3,}|\*{3,})[ \t]*$"#)
    private static let codeSpan = rx(#"`[^`\n]+`"#)
    private static let bold = rx(#"(\*\*|__)([^\n]+?)\1"#)
    private static let italicStar = rx(#"\*([^\s*][^*\n]*?)\*"#)
    private static let italicLine = rx(#"(?<![A-Za-z0-9_])_([^\s_][^_\n]*?)_(?![A-Za-z0-9_])"#)
    private static let strike = rx(#"~~([^\n]+?)~~"#)
    private static let link = rx(#"\[([^\]\n]+)\]\(([^)\n]*)\)"#)
    private static let placeholder = rx(#"\{\{[A-Z_]+\}\}"#)

    static func apply(_ ts: NSTextStorage, size: CGFloat) {
        let ns = ts.string as NSString
        ts.setAttributes(base(size), range: NSRange(location: 0, length: ns.length))
        guard ns.length > 0 else { return }
        let dim: [NSAttributedString.Key: Any] = [.foregroundColor: NT.text3]
        var loc = 0
        var code = NSRange(location: NSNotFound, length: 0)
        while loc < ns.length {
            let line = ns.lineRange(for: NSRange(location: loc, length: 0))
            loc = NSMaxRange(line)
            var end = line.length
            while end > 0, [10, 13].contains(ns.character(at: line.location + end - 1)) { end -= 1 }
            let body = NSRange(location: line.location, length: end)
            let trimmed = ns.substring(with: body).trimmingCharacters(in: .whitespaces)
            if code.location != NSNotFound {
                code.length = NSMaxRange(line) - code.location
                if trimmed.hasPrefix("```") {
                    ts.addAttributes([.font: RichMarkdown.mono(size - 1.5), .foregroundColor: NT.text3], range: body)
                    codeBox(ts, code, size)
                    code.location = NSNotFound
                } else {
                    ts.addAttributes([.font: RichMarkdown.mono(size - 1.5), .foregroundColor: NT.text], range: body)
                }
                continue
            }
            if trimmed.isEmpty { continue }
            if trimmed.hasPrefix("```") {
                code = line
                ts.addAttributes([.font: RichMarkdown.mono(size - 1.5), .foregroundColor: NT.text3], range: body)
                continue
            }
            var content = body
            if let m = heading.firstMatch(in: ts.string, range: body) {
                let level = m.range(at: 1).length
                ts.addAttribute(.mdHidden, value: true, range: m.range)
                content = NSRange(location: NSMaxRange(m.range), length: NSMaxRange(body) - NSMaxRange(m.range))
                ts.addAttribute(.font, value: RichMarkdown.font(level == 1 ? size + 5 : level == 2 ? size + 3 : size + 1, .semibold), range: content)
                let p = NSMutableParagraphStyle()
                p.lineSpacing = 3
                p.paragraphSpacing = 4
                if line.location > 0 { p.paragraphSpacingBefore = 7 }
                ts.addAttribute(.paragraphStyle, value: p, range: line)
            } else if let m = bullet.firstMatch(in: ts.string, range: body) ?? numbered.firstMatch(in: ts.string, range: body) {
                let depth = min(m.range(at: 1).length / 2, 3)
                let marker = m.range(at: 2)
                let digits = ns.substring(with: marker).first?.isNumber == true
                ts.addAttributes([.font: digits ? NSFont.monospacedDigitSystemFont(ofSize: size, weight: .regular) : RichMarkdown.font(size, .bold), .foregroundColor: NT.text3], range: NSRange(location: marker.location, length: NSMaxRange(m.range) - marker.location))
                let indent = CGFloat(depth) * 18
                let hang: CGFloat = digits ? (marker.length > 3 ? 28 : 22) : 16
                let p = NSMutableParagraphStyle()
                p.lineSpacing = 3
                p.paragraphSpacing = 4
                p.firstLineHeadIndent = indent
                p.headIndent = indent + hang
                p.tabStops = [NSTextTab(textAlignment: .left, location: indent + hang)]
                ts.addAttribute(.paragraphStyle, value: p, range: line)
                content = NSRange(location: NSMaxRange(m.range), length: NSMaxRange(body) - NSMaxRange(m.range))
            } else if let m = quote.firstMatch(in: ts.string, range: body) {
                ts.addAttributes(dim, range: m.range)
                content = NSRange(location: NSMaxRange(m.range), length: NSMaxRange(body) - NSMaxRange(m.range))
                ts.addAttribute(.foregroundColor, value: NT.text2, range: content)
                let p = NSMutableParagraphStyle()
                p.lineSpacing = 3
                p.paragraphSpacing = 5
                p.textBlocks = [RichBlock(.quote)]
                ts.addAttribute(.paragraphStyle, value: p, range: line)
            } else if rule.firstMatch(in: ts.string, range: body) != nil {
                ts.addAttributes([.foregroundColor: NT.line, .strikethroughStyle: NSUnderlineStyle.single.rawValue, .strikethroughColor: NT.text3], range: body)
                continue
            }
            inline(ts, content, size)
        }
        if code.location != NSNotFound { codeBox(ts, code, size) }
    }

    /// One rounded box around the whole fenced region, fences included —
    /// the same block instance on every paragraph is what merges them.
    private static func codeBox(_ ts: NSTextStorage, _ r: NSRange, _ size: CGFloat) {
        let block = RichBlock(.code)
        block.setWidth(size >= 13 ? 13 : 11, type: .absoluteValueType, for: .margin, edge: .maxY)
        let p = NSMutableParagraphStyle()
        p.lineSpacing = 2.5
        p.textBlocks = [block]
        ts.addAttribute(.paragraphStyle, value: p, range: r)
    }

    private static func inline(_ ts: NSTextStorage, _ r: NSRange, _ size: CGFloat) {
        guard r.length > 0 else { return }
        let s = ts.string
        var claimed: [NSRange] = []
        func free(_ m: NSTextCheckingResult) -> Bool {
            !claimed.contains { NSIntersectionRange($0, m.range).length > 0 }
        }
        for m in codeSpan.matches(in: s, range: r) where free(m) {
            claimed.append(m.range)
            ts.addAttributes([.font: RichMarkdown.mono(size - 1), .foregroundColor: NT.text, .backgroundColor: NT.selected], range: m.range)
        }
        for m in bold.matches(in: s, range: r) where free(m) {
            claimed.append(m.range)
            ts.addAttribute(.font, value: RichMarkdown.font(size, .semibold), range: m.range(at: 2))
            ts.addAttribute(.foregroundColor, value: NT.text3, range: m.range(at: 1))
            ts.addAttribute(.foregroundColor, value: NT.text3, range: NSRange(location: NSMaxRange(m.range(at: 2)), length: NSMaxRange(m.range) - NSMaxRange(m.range(at: 2))))
        }
        for m in italicStar.matches(in: s, range: r) + italicLine.matches(in: s, range: r) where free(m) {
            claimed.append(m.range)
            let i = NSFontManager.shared.convert(RichMarkdown.font(size), toHaveTrait: .italicFontMask)
            ts.addAttribute(.font, value: i, range: m.range(at: 1))
            ts.addAttribute(.foregroundColor, value: NT.text3, range: NSRange(location: m.range.location, length: 1))
            ts.addAttribute(.foregroundColor, value: NT.text3, range: NSRange(location: NSMaxRange(m.range) - 1, length: 1))
        }
        for m in strike.matches(in: s, range: r) where free(m) {
            claimed.append(m.range)
            ts.addAttribute(.strikethroughStyle, value: NSUnderlineStyle.single.rawValue, range: m.range(at: 1))
            ts.addAttribute(.foregroundColor, value: NT.text3, range: NSRange(location: m.range.location, length: 2))
            ts.addAttribute(.foregroundColor, value: NT.text3, range: NSRange(location: NSMaxRange(m.range) - 2, length: 2))
        }
        for m in link.matches(in: s, range: r) where free(m) {
            claimed.append(m.range)
            ts.addAttributes([.foregroundColor: NT.link, .underlineStyle: NSUnderlineStyle.single.rawValue], range: m.range(at: 1))
            ts.addAttribute(.foregroundColor, value: NT.text3, range: NSRange(location: NSMaxRange(m.range(at: 1)), length: NSMaxRange(m.range) - NSMaxRange(m.range(at: 1))))
            ts.addAttribute(.foregroundColor, value: NT.text3, range: NSRange(location: m.range.location, length: 1))
        }
        for m in placeholder.matches(in: s, range: r) where free(m) {
            ts.addAttributes([.font: RichMarkdown.font(size, .semibold), .foregroundColor: NT.accent], range: m.range)
        }
    }
}
