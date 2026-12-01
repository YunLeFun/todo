import SwiftUI

struct QuickAddBar: View {
    private enum ListSelection: Equatable {
        case inheritFilter
        case inbox
        case list(String)
    }

    let activeFilter: TodoFilter
    let lists: [TodoListItem]
    let onSubmit: (_ title: String, _ listId: String?, _ important: Bool, _ dueDateKey: String?, _ myDayDate: String?) -> Bool

    @State private var title: String = ""
    @State private var dueDateKey: String?
    @State private var myDay: Bool = false
    @State private var important: Bool = false
    @State private var listSelection: ListSelection = .inheritFilter
    @FocusState private var isFocused: Bool

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(spacing: 8) {
            HStack(spacing: 10) {
                TextField("添加一条待办…", text: $title)
                    .textFieldStyle(.plain)
                    .submitLabel(.done)
                    .focused($isFocused)
                    .onSubmit {
                        submit()
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

                Button {
                    submit()
                } label: {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.system(size: 32))
                        .foregroundStyle(canSubmit ? TodoColors.accent(for: colorScheme) : Color.secondary.opacity(0.4))
                        .frame(minWidth: 44, minHeight: 44)
                }
                .disabled(!canSubmit)
                .accessibilityLabel("添加待办")
            }

            if isFocused || !title.isEmpty || dueDateKey != nil || myDay || important || resolvedListId != nil {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        Button {
                            myDay.toggle()
                        } label: {
                            Label("我的一天", systemImage: myDay ? "sun.max.fill" : "sun.max")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(
                                    myDay ? TodoColors.accent(for: colorScheme).opacity(0.16) : Color(.secondarySystemBackground),
                                    in: Capsule()
                                )
                        }
                        .foregroundStyle(myDay ? TodoColors.accent(for: colorScheme) : .secondary)

                        Button {
                            let today = TodoDateUtils.todayKey()
                            dueDateKey = (dueDateKey == today) ? nil : today
                        } label: {
                            Label(dueDateKey == TodoDateUtils.todayKey() ? "今天截止" : "设今天", systemImage: "calendar")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(
                                    dueDateKey == TodoDateUtils.todayKey()
                                        ? TodoColors.accent(for: colorScheme).opacity(0.16)
                                        : Color(.secondarySystemBackground),
                                    in: Capsule()
                                )
                        }
                        .foregroundStyle(dueDateKey == TodoDateUtils.todayKey() ? TodoColors.accent(for: colorScheme) : .secondary)

                        Button {
                            let tomorrow = TodoDateUtils.tomorrowKey()
                            dueDateKey = (dueDateKey == tomorrow) ? nil : tomorrow
                        } label: {
                            Label("明天", systemImage: "sunrise")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(
                                    dueDateKey == TodoDateUtils.tomorrowKey()
                                        ? TodoColors.plannedPurple.opacity(0.16)
                                        : Color(.secondarySystemBackground),
                                    in: Capsule()
                                )
                        }
                        .foregroundStyle(dueDateKey == TodoDateUtils.tomorrowKey() ? TodoColors.plannedPurple : .secondary)

                        Button {
                            important.toggle()
                        } label: {
                            Label("重要", systemImage: important ? "star.fill" : "star")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(
                                    important ? TodoColors.importantAmber.opacity(0.16) : Color(.secondarySystemBackground),
                                    in: Capsule()
                                )
                        }
                        .foregroundStyle(important ? TodoColors.importantAmber : .secondary)

                        if !lists.isEmpty {
                            Menu {
                                Button {
                                    listSelection = .inbox
                                } label: {
                                    if resolvedListId == nil {
                                        Label("收集箱（无清单）", systemImage: "checkmark")
                                    } else {
                                        Text("收集箱（无清单）")
                                    }
                                }
                                Divider()
                                ForEach(lists) { list in
                                    Button {
                                        listSelection = .list(list.id)
                                    } label: {
                                        if resolvedListId == list.id {
                                            Label(list.value.title, systemImage: "checkmark")
                                        } else {
                                            Text(list.value.title)
                                        }
                                    }
                                }
                            } label: {
                                Label(resolvedListTitle ?? "收集箱", systemImage: "list.bullet")
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(Color(.secondarySystemBackground), in: Capsule())
                            }
                            .foregroundStyle(resolvedListId != nil ? TodoColors.accent(for: colorScheme) : .secondary)
                        }
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(.bar)
        .overlay(alignment: .top) {
            Divider()
        }
        .onChange(of: activeFilter) { _, newFilter in
            applyDefaults(for: newFilter)
        }
        .onAppear {
            applyDefaults(for: activeFilter)
        }
    }

    private var canSubmit: Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && trimmed.unicodeScalars.count <= TodoRepository.maxTitleLength
    }

    private var resolvedListId: String? {
        switch listSelection {
        case .inbox:
            return nil
        case .list(let id):
            return id
        case .inheritFilter:
            if case let .customList(id) = activeFilter { return id }
            return nil
        }
    }

    private var resolvedListTitle: String? {
        guard let id = resolvedListId else { return nil }
        return lists.first { $0.id == id }?.value.title
    }

    private func applyDefaults(for filter: TodoFilter) {
        listSelection = .inheritFilter
        switch filter {
        case .today:
            dueDateKey = TodoDateUtils.todayKey()
            myDay = true
            important = false
        case .important:
            dueDateKey = nil
            myDay = false
            important = true
        case .planned:
            dueDateKey = TodoDateUtils.todayKey()
            myDay = false
            important = false
        case .inbox, .all:
            dueDateKey = nil
            myDay = false
            important = false
        case .customList(let id):
            dueDateKey = nil
            myDay = false
            important = false
            listSelection = .list(id)
        }
    }

    private func submit() {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSubmit else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        let myDayDate = myDay ? TodoDateUtils.todayKey() : nil
        if onSubmit(trimmed, resolvedListId, important, dueDateKey, myDayDate) {
            title = ""
        }
    }
}
