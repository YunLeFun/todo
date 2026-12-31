import SwiftUI
import CoreTransferable

extension View {
    @ViewBuilder
    func conditionalDraggable<T: Transferable, Preview: View>(
        _ enabled: Bool,
        payload: @escaping @autoclosure () -> T,
        @ViewBuilder preview: () -> Preview
    ) -> some View {
        if enabled {
            self.draggable(payload(), preview: preview)
        } else {
            self
        }
    }
}

struct MacInspectorChecklistRow<FocusValue: Hashable>: View {
    let stepKey: String
    let displayName: String
    let isChecked: Bool
    @Binding var draftText: String
    let focusedField: FocusState<FocusValue?>.Binding
    let focusValue: FocusValue
    let canReorder: Bool
    let canMoveUp: Bool
    let canMoveDown: Bool
    let idPrefix: String
    let onToggle: () -> Void
    let onSubmit: () -> Void
    let onRevert: () -> Void
    let onMoveUp: () -> Void
    let onMoveDown: () -> Void
    let onDelete: () -> Void

    @State private var isHovering = false

    private var isFocused: Bool {
        focusedField.wrappedValue == focusValue
    }

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            Button(action: onToggle) {
                Image(systemName: isChecked ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(isChecked ? TodoColors.todayGreen : .secondary)
            }
            .buttonStyle(.borderless)
            .padding(.top, 2)
            .accessibilityLabel(isChecked ? "取消步骤完成" : "完成步骤")

            TextField("子步骤", text: $draftText, axis: .vertical)
                .labelsHidden()
                .textFieldStyle(.plain)
                .focused(focusedField, equals: focusValue)
                .multilineTextAlignment(.leading)
                .strikethrough(isChecked && !isFocused)
                .foregroundStyle(isChecked ? .secondary : .primary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onSubmit(onSubmit)
                .onExitCommand(perform: onRevert)
                .accessibilityIdentifier("\(idPrefix)_title_\(stepKey)")
        }
        .overlay(alignment: .topTrailing) {
            if isHovering && !isFocused {
                HStack(spacing: 4) {
                    if canReorder {
                        Button(action: onMoveUp) {
                            Image(systemName: "chevron.up")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.borderless)
                        .disabled(!canMoveUp)
                        .accessibilityIdentifier("\(idPrefix)_move_up_\(stepKey)")
                        .help("上移步骤")

                        Button(action: onMoveDown) {
                            Image(systemName: "chevron.down")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.borderless)
                        .disabled(!canMoveDown)
                        .accessibilityIdentifier("\(idPrefix)_move_down_\(stepKey)")
                        .help("下移步骤")
                    }

                    Button(action: onDelete) {
                        Image(systemName: "trash")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("删除子步骤 \(displayName)")
                    .help("删除子步骤")
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 3)
                .macFloatingActionCapsule()
                .transition(.opacity)
            }
        }
        .animation(.easeInOut(duration: 0.12), value: isHovering)
        .animation(.easeInOut(duration: 0.12), value: isFocused)
        .contentShape(Rectangle())
        .onHover { hovering in
            isHovering = hovering
        }
        .contextMenu {
            if canReorder {
                Button(action: onMoveUp) {
                    Label("上移", systemImage: "arrow.up")
                }
                .disabled(!canMoveUp)

                Button(action: onMoveDown) {
                    Label("下移", systemImage: "arrow.down")
                }
                .disabled(!canMoveDown)

                Divider()
            }

            Button(role: .destructive, action: onDelete) {
                Label("删除", systemImage: "trash")
            }
        }
        .accessibilityAction(named: "上移") {
            if canReorder && canMoveUp { onMoveUp() }
        }
        .accessibilityAction(named: "下移") {
            if canReorder && canMoveDown { onMoveDown() }
        }
        .accessibilityAction(named: "删除") {
            onDelete()
        }
    }
}
