import SwiftUI

struct TaskTagsSection: View {
    let tags: [String]
    let availableTags: [String]
    @Binding var newTagText: String
    let addTag: (String, Bool) -> Void
    let removeTag: (String) -> Void
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Section("标签（\(tags.count)/\(TodoTagHelper.maxCount)）") {
            HStack(spacing: 0) {
                ForEach(TodoTagHelper.presets, id: \.self) { preset in
                    presetButton(preset)
                }
            }
            .frame(maxWidth: 320, alignment: .leading)

            let customTags = tags.filter { !TodoTagHelper.presets.contains($0) }
            if !customTags.isEmpty {
                FlowLayout(spacing: 8, lineSpacing: 6) {
                    ForEach(customTags, id: \.self) { tag in
                        HStack(spacing: 2) {
                            TagColorMenu(tag: tag)
                            Button {
                                removeTag(tag)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.caption)
                                    .frame(width: 30, height: 32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("移除标签 \(tag)")
                        }
                        .foregroundStyle(.primary)
                        .padding(.leading, 10)
                        .padding(.trailing, 2)
                        .background(Color(.secondarySystemBackground), in: Capsule())
                    }
                }
            }

            HStack(spacing: 8) {
                TextField(
                    tags.count >= TodoTagHelper.maxCount
                        ? "已达 \(TodoTagHelper.maxCount) 个标签上限"
                        : "添加自定义标签",
                    text: $newTagText
                )
                .disabled(tags.count >= TodoTagHelper.maxCount)
                .onSubmit {
                    addTag(newTagText, false)
                }

                let canAdd = !newTagText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && tags.count < TodoTagHelper.maxCount
                if canAdd {
                    Button("添加") {
                        addTag(newTagText, false)
                    }
                    .buttonStyle(.borderless)
                }
            }

            let existingKeys = Set((tags + TodoTagHelper.presets).map { TodoTagHelper.tagKey($0) })
            let suggestions: [String] = {
                var seen = existingKeys
                var list: [String] = []
                for tag in availableTags {
                    let cleaned = TodoTagHelper.normalizeSingle(tag, maxCodePoints: TodoTagHelper.maxLength)
                    guard !cleaned.isEmpty else { continue }
                    let key = TodoTagHelper.canonicalKey(cleaned)
                    guard !seen.contains(key) else { continue }
                    seen.insert(key)
                    list.append(cleaned)
                    if list.count >= 10 { break }
                }
                return list
            }()
            if !suggestions.isEmpty && tags.count < TodoTagHelper.maxCount {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(suggestions, id: \.self) { tag in
                            Button {
                                addTag(tag, true)
                            } label: {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(TodoColors.tagAccentColor(for: tag))
                                        .frame(width: 7, height: 7)
                                    Text("+ \(tag)")
                                        .font(.caption)
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(Color(.secondarySystemBackground), in: Capsule())
                            }
                            .buttonStyle(.borderless)
                            .foregroundStyle(.primary)
                        }
                    }
                }
            }
        }
    }

    private func presetButton(_ preset: String) -> some View {
        let selected = tags.contains(preset)
        let color = TodoColors.tagAccentColor(for: preset)
        return Button {
            if selected { removeTag(preset) } else { addTag(preset, true) }
        } label: {
            ZStack {
                Circle().fill(color).frame(width: 22, height: 22)
                if selected {
                    Circle().strokeBorder(color, lineWidth: 2).frame(width: 30, height: 30)
                    Image(systemName: "checkmark")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(colorScheme == .dark ? Color.black : Color.white)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!selected && tags.count >= TodoTagHelper.maxCount)
        .accessibilityLabel(preset)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityHint(selected ? "从当前待办移除" : "添加到当前待办")
    }
}
