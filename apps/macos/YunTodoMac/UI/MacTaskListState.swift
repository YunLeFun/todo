import Foundation

/// The derived task list is independent of layout, focus and the quick-add draft.
struct MacTaskListState {
    struct PlannedBucket: Identifiable {
        let horizon: PlannedHorizon
        let tasks: [TodoTaskItem]
        let overdueTargets: [TodoTaskItem]
        var id: PlannedHorizon { horizon }
    }

    let snapshot: TodoUiSnapshot
    let syncState: SyncUiState
    let authSnapshot: AuthSnapshot
    let listTitlesById: [String: String]
    let currentViewTags: [TodoTagCount]
    let uncategorizedCount: Int
    let activeTasks: [TodoTaskItem]
    let completedTasks: [TodoTaskItem]
    let displayedActive: [TodoTaskItem]
    let displayedCompleted: [TodoTaskItem]
    let isTagGrouped: Bool
    let groupedTagBuckets: [TodoTagGroupBucket<TodoTaskItem>]
    let plannedBuckets: [PlannedBucket]
    let todayOverdueTargets: [TodoTaskItem]
    let isEmpty: Bool
    let hasBanners: Bool
    let showListChip: Bool
    let currentCustomList: TodoListItem?
    let hasSelectableTasks: Bool
    let visibleSelectableTaskIds: [String]
    let allVisibleSelected: Bool
    let batchWillComplete: Bool
    let batchWillAddMyDay: Bool
    let batchWillMarkImportant: Bool

    struct Input: Equatable {
        var snapshot: TodoUiSnapshot
        var syncState: SyncUiState
        var authSnapshot: AuthSnapshot
        var filter: TodoFilter
        var sortMode: TodoSortMode
        var searchText: String
        var tagFilter: TodoTagFilter
        var viewMode: TodoTaskViewMode
        var myDayStrategy: MyDayDisplayStrategy
        var today: Date
        var lingering: TaskCompletionLingerStore
        var isMultiSelectMode: Bool
        var showCompleted: Bool
        var selectedTaskIds: Set<String>
    }

    /// Keep one result per window. Arrays in an unchanged snapshot share their storage.
    final class Cache {
        private var last: (input: Input, state: MacTaskListState)?

        func state(for input: Input) -> MacTaskListState {
            if let last, last.input == input { return last.state }
            let state = input.makeState()
            last = (input, state)
            return state
        }
    }
}

private extension MacTaskListState.Input {
    func makeState() -> MacTaskListState {
        typealias PlannedBucket = MacTaskListState.PlannedBucket
        let listTitlesById = Dictionary(snapshot.lists.map { ($0.id, $0.value.title) }, uniquingKeysWith: { _, latest in latest })

        let filteredByRoute = filter.filterTasks(snapshot.tasks, today: today, myDayStrategy: myDayStrategy)
        let baseFiltered = searchText.isEmpty ? filteredByRoute : filteredByRoute.filter { task in
            TodoSearchHelper.matches(task, query: searchText, listTitles: listTitlesById)
        }
        let currentViewTags = TodoTagHelper.tagCountsFromLists(baseFiltered.map(\.value.tags))
        let uncategorizedCount = baseFiltered.filter {
            !$0.value.isCompleted && TodoTagHelper.readTaskTags($0.value.tags).isEmpty
        }.count
        let filtered: [TodoTaskItem] = {
            switch tagFilter {
            case .all:
                return baseFiltered
            case .uncategorized:
                return baseFiltered.filter { TodoTagHelper.readTaskTags($0.value.tags).isEmpty }
            case .tag(let raw):
                let tagKey = TodoTagHelper.tagKey(raw)
                guard !tagKey.isEmpty else { return baseFiltered }
                return baseFiltered.filter { task in
                    TodoTagHelper.readTaskTags(task.value.tags).contains {
                        TodoTagHelper.tagKey($0) == tagKey
                    }
                }
            }
        }()
        let activeTasks = sortMode.sortTasks(filtered.filter { !$0.value.isCompleted })
        let completedTasks = filtered.filter(\.value.isCompleted)
        let allTasksById = lingering.isEmpty ? [:] : Dictionary(
            snapshot.tasks.lazy.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest }
        )
        let displayedActive = lingering.isEmpty ? activeTasks : lingering.displayedActiveTasks(
            baseActive: activeTasks,
            allTasksById: allTasksById
        )
        let displayedCompleted = lingering.displayedCompletedTasks(baseCompleted: completedTasks)
        let isTagGrouped = filter != .planned && viewMode == .byTag
        let groupedTagBuckets: [TodoTagGroupBucket<TodoTaskItem>] = isTagGrouped
            ? TodoTagHelper.groupTasksByTag(
                displayedActive,
                tagsForItem: \.value.tags,
                tagFilter: tagFilter,
                searchQuery: searchText
            )
            : []
        let plannedBuckets: [PlannedBucket] = {
            guard filter == .planned else { return [] }
            let buckets = Dictionary(grouping: activeTasks) {
                TodoDateUtils.bucketForDueDate($0.value.dueDateKey, today: today)
            }
            return PlannedHorizon.allCases.compactMap { horizon in
                let bucket = buckets[horizon] ?? []
                let displayedBucket = lingering.isEmpty ? bucket : lingering.displayedActiveTasks(
                    baseActive: bucket,
                    allTasksById: allTasksById,
                    plannedHorizon: horizon,
                    matchAnyHorizon: false
                )
                guard !displayedBucket.isEmpty else { return nil }
                let overdueTargets = horizon == .overdue
                    ? displayedBucket.filter { !$0.value.isCompleted && !lingering.contains($0.id) }
                    : []
                return PlannedBucket(horizon: horizon, tasks: displayedBucket, overdueTargets: overdueTargets)
            }
        }()

        let todayOverdueTargets: [TodoTaskItem] = (filter == .today && myDayStrategy == .includeOverdue)
            ? activeTasks.filter {
                !lingering.contains($0.id)
                    && TodoDateUtils.bucketForDueDate($0.value.dueDateKey, today: today) == .overdue
            }
            : []

        let hasVisibleActive = filter == .planned ? !plannedBuckets.isEmpty : !displayedActive.isEmpty
        let isEmpty = !hasVisibleActive && displayedCompleted.isEmpty
        let hasBanners = !syncState.notices.isEmpty || authSnapshot.status == .reauthRequired
        let showListChip: Bool = {
            if case .customList = filter { return false }
            return true
        }()
        let currentCustomList: TodoListItem? = {
            if case let .customList(listId) = filter {
                return snapshot.lists.first(where: { $0.id == listId })
            }
            return nil
        }()
        let visibleSelectableTaskIds: [String] = {
            guard isMultiSelectMode else { return [] }
            var ids: [String] = []
            if filter == .planned {
                ids.append(contentsOf: plannedBuckets.flatMap { $0.tasks.map(\.id) })
            } else if isTagGrouped && !groupedTagBuckets.isEmpty {
                ids.append(contentsOf: groupedTagBuckets.flatMap { $0.items.map(\.id) })
            } else {
                ids.append(contentsOf: displayedActive.map(\.id))
            }
            if showCompleted {
                ids.append(contentsOf: displayedCompleted.map(\.id))
            }
            // A task can appear in more than one tag group.
            guard isTagGrouped else { return ids }
            var seen: Set<String> = []
            return ids.filter { seen.insert($0).inserted }
        }()
        let allVisibleSelected = !visibleSelectableTaskIds.isEmpty && visibleSelectableTaskIds.allSatisfy(selectedTaskIds.contains)
        let selectedTaskObjects = selectedTaskIds.isEmpty ? [] : snapshot.tasks.filter { selectedTaskIds.contains($0.id) }
        let batchWillComplete = selectedTaskObjects.contains { !$0.value.isCompleted }
        let batchWillAddMyDay = selectedTaskObjects.contains { !$0.value.isInMyDay(today: today) }
        let batchWillMarkImportant = selectedTaskObjects.contains { !$0.value.isImportant }

        return MacTaskListState(
            snapshot: snapshot,
            syncState: syncState,
            authSnapshot: authSnapshot,
            listTitlesById: listTitlesById,
            currentViewTags: currentViewTags,
            uncategorizedCount: uncategorizedCount,
            activeTasks: activeTasks,
            completedTasks: completedTasks,
            displayedActive: displayedActive,
            displayedCompleted: displayedCompleted,
            isTagGrouped: isTagGrouped,
            groupedTagBuckets: groupedTagBuckets,
            plannedBuckets: plannedBuckets,
            todayOverdueTargets: todayOverdueTargets,
            isEmpty: isEmpty,
            hasBanners: hasBanners,
            showListChip: showListChip,
            currentCustomList: currentCustomList,
            hasSelectableTasks: hasVisibleActive || (showCompleted && !displayedCompleted.isEmpty),
            visibleSelectableTaskIds: visibleSelectableTaskIds,
            allVisibleSelected: allVisibleSelected,
            batchWillComplete: batchWillComplete,
            batchWillAddMyDay: batchWillAddMyDay,
            batchWillMarkImportant: batchWillMarkImportant
        )
    }
}
