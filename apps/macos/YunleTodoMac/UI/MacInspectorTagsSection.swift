import SwiftUI

extension View {
    func macTaskInspectorForm() -> some View {
        formStyle(.grouped)
            // Add to the grouped inspector’s native inset without moving the scroller.
            .contentMargins(.horizontal, 6, for: .scrollContent)
    }
}

struct MacInspectorTagsSection: View {
    let tags: [String]
    let availableTags: [String]
    @Binding var draft: String
    @Binding var error: String?
    let update: ([String]) -> Void

    @State private var hoveredPreset: String?
    @Environment(\.colorScheme) private var colorScheme
    private var isFull: Bool { tags.count >= TodoTagHelper.maxCount }

    static func suggestions(available: [String], excluding selected: [String]) -> [String] {
        var seen = Set((selected + TodoTagHelper.presets).map { TodoTagHelper.canonicalKey($0) })
        return available.compactMap { raw in
            let tag = TodoTagHelper.normalizeSingle(raw, maxCodePoints: TodoTagHelper.maxLength)
            guard !tag.isEmpty, seen.insert(TodoTagHelper.canonicalKey(tag)).inserted else { return nil }
            return tag
        }
    }

    var body: some View {
        Section("标签（\(tags.count)/\(TodoTagHelper.maxCount)）") {
            HStack(spacing: 8) {
                ForEach(TodoTagHelper.presets, id: \.self) { preset in
                    colorButton(preset)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            let customTags = tags.filter { !TodoTagHelper.presets.contains($0) }
            if !customTags.isEmpty {
                FlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(customTags, id: \.self) { tag in
                        HStack(spacing: 5) {
                            Text(tag.hasPrefix("#") ? tag : "#\(tag)")
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                                .help(tag)
                            Button {
                                remove(tag)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("移除标签 \(tag)")
                            .help("移除标签 \(tag)")
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.secondary.opacity(0.14), in: Capsule())
                    }
                }
            }

            if isFull {
                Text("已达 \(TodoTagHelper.maxCount) 个标签上限")
                    .foregroundStyle(.secondary)
            }
            if !isFull || !draft.isEmpty {
                let choices = Self.suggestions(available: availableTags, excluding: tags)
                HStack(spacing: 8) {
                    TextField("添加标签", text: $draft, prompt: Text("添加标签…"))
                        .labelsHidden()
                        .onChange(of: draft) { error = nil }
                        .onSubmit { if !isFull { add() } }
                    if !isFull && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button("添加") { add() }
                            .controlSize(.small)
                    } else if !isFull && !choices.isEmpty {
                        Menu("已有标签") {
                            ForEach(choices, id: \.self) { tag in
                                Button(tag) { add(tag) }
                            }
                        }
                        .fixedSize()
                        .controlSize(.small)
                    }
                }
                let query = TodoTagHelper.canonicalKey(draft)
                if !isFull && !query.isEmpty {
                    let matches = choices.filter { $0.localizedCaseInsensitiveContains(query) }
                    if !matches.isEmpty {
                        FlowLayout(spacing: 6, lineSpacing: 6) {
                            ForEach(matches.prefix(5), id: \.self) { tag in
                                Button("#\(tag)") { add(tag, completing: true) }
                                    .lineLimit(1)
                                    .controlSize(.small)
                                    .help("添加标签 \(tag)")
                            }
                        }
                    }
                }
                if let error {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(TodoColors.overdueRed)
                }
            }
        }
    }

    private func colorButton(_ preset: String) -> some View {
        let selected = tags.contains(preset)
        let color = TodoColors.tagAccentColor(for: preset)
        return Button {
            if selected { remove(preset) } else { add(preset) }
        } label: {
            ZStack {
                Circle()
                    .fill(color)
                    .frame(width: 16, height: 16)
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(colorScheme == .dark ? Color.black : Color.white)
                }
                Circle()
                    .strokeBorder(color, lineWidth: 1.5)
                    .frame(width: 22, height: 22)
                    .opacity(selected ? 1 : hoveredPreset == preset ? 0.5 : 0)
            }
            .frame(width: 28, height: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isFull && !selected)
        .onHover { inside in
            if inside { hoveredPreset = preset }
            else if hoveredPreset == preset { hoveredPreset = nil }
        }
        .help(selected ? "移除\(preset)" : "添加\(preset)")
        .accessibilityLabel(preset)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func remove(_ tag: String) {
        error = nil
        update(tags.filter { $0 != tag })
    }

    private func add(_ suggestion: String? = nil, completing: Bool = false) {
        let merged = TodoTagHelper.mergeNewTag(existing: tags, rawInput: suggestion ?? draft)
        error = merged.error
        guard merged.error == nil else { return }
        if suggestion == nil || completing { draft = "" }
        if merged.next != tags { update(merged.next) }
    }
}
