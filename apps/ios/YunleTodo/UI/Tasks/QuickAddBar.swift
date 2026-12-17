import SwiftUI

struct QuickAddBar: View {
    private enum ListSelection: Equatable {
        case inheritFilter
        case inbox
        case list(String)
    }

    let activeFilter: TodoFilter
    let lists: [TodoListItem]
    var selectedTag: String? = nil
    var availableTags: [String] = []
    let onSubmit: (_ title: String, _ listId: String?, _ important: Bool, _ dueDateKey: String?, _ myDayDate: String?, _ tags: [String]) -> Bool

    @Environment(TodoAppContainer.self) private var container
    @State private var showingSmartAdd = false
    @State private var title: String = ""
    @State private var dueDateKey: String?
    @State private var myDay: Bool = false
    @State private var important: Bool = false
    @State private var listSelection: ListSelection = .inheritFilter
    @FocusState private var isFocused: Bool

    var body: some View {
        let showChips = isFocused || !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let trailingQuery = TodoTagHelper.detectTrailingTagQuery(title)
        let prefixTags = trailingQuery.map {
            TodoTagHelper.parseQuickAddTags(String(title[..<$0.tokenRange.lowerBound])).tags
        } ?? []
        let autocompleteTags: [String] = {
            guard isFocused, let trailingQuery else { return [] }
            return TodoTagHelper.autocompleteCandidates(
                query: trailingQuery.query,
                existingTags: availableTags,
                excludeTags: prefixTags
            )
        }()
        let parsedPreview = TodoTagHelper.parseQuickAddTags(
            title,
            presetTags: selectedTag.map { [$0] } ?? []
        )

        VStack(spacing: 8) {
            if !autocompleteTags.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(autocompleteTags, id: \.self) { candidate in
                            Button {
                                TodoFeedbackEngine.shared.playLightTap()
                                title = TodoTagHelper.applyTagAutocomplete(title, selectedTag: candidate)
                            } label: {
                                HStack(spacing: 4) {
                                    Circle()
                                        .fill(TodoColors.tagAccentColor(for: candidate))
                                        .frame(width: 6, height: 6)
                                    Text("#\(candidate)")
                                        .font(.caption.weight(.medium))
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(Color(.secondarySystemBackground), in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                }
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }

            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    Button {
                        isFocused = false
                        showingSmartAdd = true
                    } label: {
                        Image(systemName: "sparkles")
                            .font(.body.weight(.medium))
                            .foregroundStyle(TodoColors.accent)
                            .frame(width: 32, height: 32)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("智能添加")
                    .sheet(isPresented: $showingSmartAdd) {
                        NavigationStack {
                            SmartAddView(container: container, text: title, origin: resolvedListId.map { .personal(.customList($0)) }, preset: selectedTag, onSaved: { title = "" }) {
                                showingSmartAdd = false
                            }
                        }
                        .presentationDragIndicator(.visible)
                    }
                    TextField("添加一条待办（支持 #标签）…", text: $title)
                        .textFieldStyle(.plain)
                        .submitLabel(.done)
                        .focused($isFocused)
                        .onSubmit {
                            submit()
                        }

                    Button {
                        submit()
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 28))
                            .foregroundStyle(canSubmit ? TodoColors.accent : Color.secondary.opacity(0.35))
                            .frame(minWidth: 32, minHeight: 32)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSubmit)
                    .accessibilityLabel("添加待办")
                }
                .padding(.leading, 14)
                .padding(.trailing, 6)
                .padding(.vertical, 5)
                .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 20, style: .continuous))

                if isFocused {
                    Button {
                        isFocused = false
                    } label: {
                        Image(systemName: "keyboard.chevron.compact.down")
                            .font(.system(size: 18, weight: .medium))
                            .foregroundStyle(.secondary)
                            .frame(width: 36, height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("收起键盘")
                    .transition(.scale.combined(with: .opacity))
                }
            }
            .padding(.horizontal, 16)

            if showChips {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            myDay.toggle()
                        } label: {
                            Label("我的一天", systemImage: myDay ? "sun.max.fill" : "sun.max")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .frame(minHeight: 30)
                                .background(
                                    myDay ? TodoColors.accent.opacity(0.16) : Color(.secondarySystemBackground),
                                    in: Capsule()
                                )
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(myDay ? TodoColors.accent : .secondary)

                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            let today = TodoDateUtils.todayKey()
                            dueDateKey = (dueDateKey == today) ? nil : today
                        } label: {
                            Label(dueDateKey == TodoDateUtils.todayKey() ? "今天截止" : "设今天", systemImage: "calendar")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .frame(minHeight: 30)
                                .background(
                                    dueDateKey == TodoDateUtils.todayKey()
                                        ? TodoColors.accent.opacity(0.16)
                                        : Color(.secondarySystemBackground),
                                    in: Capsule()
                                )
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(dueDateKey == TodoDateUtils.todayKey() ? TodoColors.accent : .secondary)

                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            let tomorrow = TodoDateUtils.tomorrowKey()
                            dueDateKey = (dueDateKey == tomorrow) ? nil : tomorrow
                        } label: {
                            Label("明天", systemImage: "sunrise")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .frame(minHeight: 30)
                                .background(
                                    dueDateKey == TodoDateUtils.tomorrowKey()
                                        ? TodoColors.plannedPurple.opacity(0.16)
                                        : Color(.secondarySystemBackground),
                                    in: Capsule()
                                )
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(dueDateKey == TodoDateUtils.tomorrowKey() ? TodoColors.plannedPurple : .secondary)

                        Button {
                            TodoFeedbackEngine.shared.playLightTap()
                            important.toggle()
                        } label: {
                            Label("重要", systemImage: important ? "star.fill" : "star")
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .frame(minHeight: 30)
                                .background(
                                    important ? TodoColors.importantAmber.opacity(0.16) : Color(.secondarySystemBackground),
                                    in: Capsule()
                                )
                        }
                        .buttonStyle(.plain)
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
                                    .frame(minHeight: 30)
                                    .background(Color(.secondarySystemBackground), in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(resolvedListId != nil ? TodoColors.accent : .secondary)
                        }

                        ForEach(Array(parsedPreview.tags.prefix(3)), id: \.self) { tag in
                            HStack(spacing: 4) {
                                Circle()
                                    .fill(TodoColors.tagAccentColor(for: tag))
                                    .frame(width: 7, height: 7)
                                Text("#\(tag)")
                                    .font(.caption.weight(.medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(TodoColors.accent)
                            .padding(.horizontal, 10)
                            .frame(minHeight: 30)
                            .background(TodoColors.accent.opacity(0.14), in: Capsule())
                        }
                        if parsedPreview.tags.count > 3 {
                            Text("+\(parsedPreview.tags.count - 3)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 8)
                                .frame(minHeight: 30)
                                .background(Color(.secondarySystemBackground), in: Capsule())
                        }
                    }
                    .padding(.horizontal, 16)
                }
                .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
        }
        .padding(.vertical, 8)
        .background(.bar)
        .overlay(alignment: .top) {
            Divider()
        }
        .animation(.snappy(duration: 0.24), value: showChips)
        .animation(.snappy(duration: 0.2), value: isFocused)
        .onChange(of: activeFilter) { _, newFilter in
            applyDefaults(for: newFilter)
        }
        .onAppear {
            applyDefaults(for: activeFilter)
        }
    }

    private var canSubmit: Bool {
        let parsed = TodoTagHelper.parseQuickAddTags(title, presetTags: selectedTag.map { [$0] } ?? [])
        return !parsed.title.isEmpty && parsed.title.unicodeScalars.count <= TodoRepository.maxTitleLength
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
        let parsed = TodoTagHelper.parseQuickAddTags(title, presetTags: selectedTag.map { [$0] } ?? [])
        guard !parsed.title.isEmpty, parsed.title.unicodeScalars.count <= TodoRepository.maxTitleLength else { return }
        TodoFeedbackEngine.shared.playMediumTap()
        let myDayDate = myDay ? TodoDateUtils.todayKey() : nil
        if onSubmit(parsed.title, resolvedListId, important, dueDateKey, myDayDate, parsed.tags) {
            title = ""
        }
    }
}
