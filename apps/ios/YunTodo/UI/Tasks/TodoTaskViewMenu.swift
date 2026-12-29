import SwiftUI

struct TodoTaskViewPreferences: Equatable {
    var group: TodoTaskViewMode = .flat
    var sort: TodoSortMode = .default
    var ignoreOrganizing = false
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
            ignoreOrganizing: saved?["ignoreOrganizing"] as? Bool ?? false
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

    private var modes: [TodoSortMode] {
        TodoSortMode.allCases.filter { !shared || ($0 != .manual && $0 != .default) }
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
                    }
                    .accessibilityIdentifier("task_sort_\(mode.rawValue)")
                    .accessibilityAddTraits(mode == options.sort ? .isSelected : [])
                    if mode == .updated && options.sort == .updated {
                        Toggle("忽略整理操作", isOn: $options.ignoreOrganizing)
                            .accessibilityIdentifier("task_ignore_organizing")
                            .accessibilityHint("修改标签、清单或日期时保留排序位置")
                            .help("修改标签、清单或日期时保留排序位置")
                    }
                }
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
