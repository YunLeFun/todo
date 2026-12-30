import SwiftUI

struct TodoTaskViewPreferences: Equatable {
    var group: TodoTaskViewMode = .flat
    var sort: TodoSortMode = .default
    var ignoreOrganizing = true
}

struct TodoTaskViewScope: Equatable {
    let uid: String
    let route: String
    var deployment = TodoConfig.deploymentStorageScope

    private var key: String {
        "yunle.todo.taskView.\(deployment).\(uid.utf8.count):\(uid).\(route)"
    }

    func load(defaults: UserDefaults = .standard) -> TodoTaskViewPreferences {
        let saved = defaults.dictionary(forKey: key)
        let shared = route.hasPrefix("shared:")
        var sort = (saved?["sort"] as? String).flatMap(TodoSortMode.init(rawValue:)) ?? .default
        if shared && (sort == .manual || sort == .default) { sort = .updated }
        return TodoTaskViewPreferences(
            group: (saved?["group"] as? String).flatMap(TodoTaskViewMode.init(rawValue:))
                ?? TodoTagHelper.viewMode(forKey: route, defaults: defaults),
            sort: sort,
            ignoreOrganizing: saved?["ignoreOrganizing"] as? Bool ?? true
        )
    }

    func save(_ preferences: TodoTaskViewPreferences, defaults: UserDefaults = .standard) {
        defaults.set([
            "group": preferences.group.rawValue,
            "sort": preferences.sort.rawValue,
            "ignoreOrganizing": preferences.ignoreOrganizing,
        ], forKey: key)
        if var legacy = defaults.dictionary(forKey: TodoTagHelper.viewModeDefaultsKey),
           legacy.removeValue(forKey: route) != nil {
            defaults.set(legacy, forKey: TodoTagHelper.viewModeDefaultsKey)
        }
    }

    // Only explicit edits write settings. Loading another account or list never
    // writes the previous screen's selection into the new scope.
    func binding(_ state: Binding<TodoTaskViewPreferences>) -> Binding<TodoTaskViewPreferences> {
        Binding(get: { state.wrappedValue }, set: { next in
            state.wrappedValue = next
            save(next)
        })
    }
}

struct TodoTaskViewMenu: View {
    @Binding var options: TodoTaskViewPreferences
    var planned = false
    var shared = false
    var reorderUnavailableReason: String? = nil

    private var modes: [TodoSortMode] {
        TodoSortMode.allCases.filter { !shared || ($0 != .manual && $0 != .default) }
    }

    private var manualSortHint: String {
        #if os(iOS)
        return reorderUnavailableReason ?? "点「···」→「调整顺序」，拖动待办"
        #else
        return reorderUnavailableReason ?? "拖动未完成的待办即可调整顺序，并自动切换到手动排序"
        #endif
    }

    private var ignoreOrganizingSubtitle: String {
        if options.sort == .updated {
            return shared ? "修改标签、指派或日期不影响排序" : "修改清单、标签或日期不影响排序"
        }
        return "仅「最近更新」排序下生效"
    }

    var body: some View {
        Menu {
            if !planned {
                Section("分组") {
                    Picker("分组", selection: $options.group) {
                        Text("平铺").tag(TodoTaskViewMode.flat)
                        Text("按标签").tag(TodoTaskViewMode.byTag)
                    }
                    .pickerStyle(.inline)
                    .accessibilityIdentifier("task_view_group")
                }
            }
            Section(planned || options.group == .byTag ? "组内排序" : "排序方式") {
                ForEach(modes, id: \.self) { mode in
                    Button {
                        options.sort = mode
                    } label: {
                        if mode == options.sort {
                            Label(mode.label, systemImage: "checkmark")
                        } else {
                            Text(mode.label)
                        }
                        #if os(iOS)
                        if mode == .manual {
                            Text(manualSortHint)
                        }
                        #endif
                    }
                    .accessibilityHint(mode == .manual ? manualSortHint : "")
                    #if os(macOS)
                    .help(mode == .manual ? manualSortHint : mode.label)
                    #endif
                    .accessibilityIdentifier("task_sort_\(mode.rawValue)")
                    .accessibilityAddTraits(mode == options.sort ? .isSelected : [])
                }
            }
            Section {
                Toggle(isOn: $options.ignoreOrganizing) {
                    Text("忽略整理操作")
                    Text(ignoreOrganizingSubtitle)
                }
                .disabled(options.sort != .updated)
                .accessibilityIdentifier("task_ignore_organizing")
                .accessibilityHint(ignoreOrganizingSubtitle)
                .help(ignoreOrganizingSubtitle)
            }
        } label: {
            Label("分组与排序", systemImage: "arrow.up.arrow.down")
        }
        #if os(iOS)
        .menuActionDismissBehavior(.disabled)
        #endif
        .accessibilityIdentifier("task_view_menu")
        .help("分组与排序 · \(options.sort.label)")
    }
}
