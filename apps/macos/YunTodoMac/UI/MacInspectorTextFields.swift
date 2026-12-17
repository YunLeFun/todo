import SwiftUI

struct MacInspectorTitleField: View {
    @Binding var text: String

    var body: some View {
        TextField("待办标题", text: $text, prompt: Text("输入标题…"), axis: .vertical)
            .labelsHidden()
            .textFieldStyle(.plain)
            .multilineTextAlignment(.leading)
            .font(.headline)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct MacInspectorNoteEditor: View {
    @Binding var text: String

    var body: some View {
        TextEditor(text: $text)
            .font(.body)
            .scrollContentBackground(.hidden)
            .accessibilityLabel("备注")
            .overlay(alignment: .topLeading) {
                if text.isEmpty {
                    Text("添加备注…")
                        .font(.body)
                        .foregroundStyle(.placeholder)
                        .padding(.leading, 5)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            // Offset the native text container's leading inset inside the form row.
            .padding(.leading, -5)
            .frame(maxWidth: .infinity, minHeight: 96, alignment: .topLeading)
    }
}
