package `fun`.yunle.todo.data.model

import org.json.JSONArray
import org.json.JSONObject

// Use the same validation for root rows, membership and saved order.
internal val TodoListItem.sidebarGroup: TodoListGroupRef?
    get() {
        val id = value.groupId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val name = value.groupName?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return TodoListGroupRef(id, name)
    }

data class ListGroupBucket(
    val group: TodoListGroupRef,
    val lists: List<TodoListItem>,
    val isCollapsed: Boolean,
) {
    fun openTaskCount(activeTasks: List<TodoTaskItem>): Int {
        val listIds = lists.mapTo(HashSet()) { it.id }
        return activeTasks.count { task ->
            val listId = task.value.listId
            listId != null && listIds.contains(listId)
        }
    }
}

data class ListGroupPreferences(
    val collapsedGroupIds: Set<String> = emptySet(),
    val groupOrder: List<String> = emptyList(),
    val rootOrder: List<SidebarItem> = emptyList(),
    val listOrderByGroup: Map<String, List<String>> = emptyMap(),
) {
    fun togglingCollapsed(groupId: String): ListGroupPreferences {
        val normalized = normalizeId(groupId) ?: return this
        return settingCollapsed(normalized, collapsed = !collapsedGroupIds.contains(normalized))
    }

    fun settingCollapsed(groupId: String, collapsed: Boolean): ListGroupPreferences {
        val normalized = normalizeId(groupId) ?: return this
        val nextCollapsed = if (collapsed) {
            collapsedGroupIds + normalized
        } else {
            collapsedGroupIds - normalized
        }
        return copy(collapsedGroupIds = nextCollapsed)
    }

    fun removing(groupId: String): ListGroupPreferences {
        val normalized = normalizeId(groupId) ?: return this
        return copy(
            collapsedGroupIds = collapsedGroupIds - normalized,
            groupOrder = groupOrder.filterNot { it == normalized },
            rootOrder = rootOrder - SidebarItem.Group(normalized),
            listOrderByGroup = listOrderByGroup - normalized,
        )
    }

    fun moving(groupId: String, delta: Int, currentOrderedIds: List<String>): ListGroupPreferences {
        val normalized = normalizeId(groupId) ?: return this
        if (delta == 0) return this
        val baseOrder = normalizeOrder(currentOrderedIds)
        val index = baseOrder.indexOf(normalized)
        if (index == -1) return this
        val step = if (delta < 0) -1 else 1
        val targetIndex = index + step
        if (targetIndex !in baseOrder.indices) return this
        val mutable = baseOrder.toMutableList()
        val moved = mutable.removeAt(index)
        mutable.add(targetIndex, moved)
        return reordering(mutable)
    }

    fun reordering(orderedIds: List<String>): ListGroupPreferences {
        val incoming = normalizeOrder(orderedIds)
        val incomingSet = incoming.toHashSet()
        val trailing = groupOrder.filterNot { incomingSet.contains(it) }
        val next = incoming.iterator()
        val roots = if (rootOrder.isEmpty()) emptyList() else buildList {
            // A groups-only reorder keeps independent lists in the same slots.
            for (item in rootOrder) {
                if (item !is SidebarItem.Group) add(item)
                else if (item.id in incomingSet && next.hasNext()) add(SidebarItem.Group(next.next()))
            }
            for (id in next) add(SidebarItem.Group(id))
        }
        return copy(groupOrder = incoming + trailing, rootOrder = roots)
    }

    fun withSidebarOrder(siblings: List<SidebarItem>, groupId: String?, lists: List<TodoListItem>): ListGroupPreferences {
        val parents = lists.associate { it.id to it.sidebarGroup?.id }
        val groupIds = parents.values.filterNotNull().toSet()
        val roots = (if (groupId == null) siblings else rootOrder).filter { item ->
            when (item) {
                is SidebarItem.Group -> item.id in groupIds
                is SidebarItem.ListItem -> item.id in parents && parents[item.id] == null
            }
        }
        val children = listOrderByGroup.filterKeys { it in groupIds }
            .mapValues { (group, order) -> order.filter { parents[it] == group } }.toMutableMap()
        if (groupId != null) children[groupId] = siblings.map { it.id }
        return copy(
            groupOrder = if (groupId == null) roots.filterIsInstance<SidebarItem.Group>().map { it.id }
                else groupOrder.filter { it in groupIds },
            rootOrder = roots,
            listOrderByGroup = children,
        )
    }

    fun toJson(): String =
        JSONObject().apply {
            put("collapsedGroupIds", JSONArray(collapsedGroupIds.sorted()))
            put("groupOrder", JSONArray(groupOrder))
            put("rootOrder", JSONArray(rootOrder.map { it.key }))
            put("listOrderByGroup", JSONObject().apply {
                for ((id, order) in listOrderByGroup) put(id, JSONArray(order))
            })
        }.toString()

    companion object {
        fun fromJson(raw: String?): ListGroupPreferences {
            if (raw.isNullOrBlank()) return ListGroupPreferences()
            val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return ListGroupPreferences()
            fun ids(array: JSONArray?): List<String> = if (array == null) emptyList() else normalizeOrder(
                (0 until array.length()).mapNotNull { array.opt(it) as? String },
            )
            val children = obj.optJSONObject("listOrderByGroup")
            return ListGroupPreferences(
                collapsedGroupIds = ids(obj.optJSONArray("collapsedGroupIds")).toSet(),
                groupOrder = ids(obj.optJSONArray("groupOrder")),
                rootOrder = ids(obj.optJSONArray("rootOrder")).mapNotNull(SidebarItem::fromKey),
                listOrderByGroup = if (children == null) emptyMap() else children.keys().asSequence()
                    .associateWith { ids(children.optJSONArray(it)) },
            )
        }

        fun buildBuckets(
            lists: List<TodoListItem>,
            prefs: ListGroupPreferences,
        ): List<ListGroupBucket> {
            data class GroupAggregate(
                var name: String,
                var updatedAt: String,
                var sourceListId: String,
                val items: MutableList<TodoListItem>,
            )

            val grouped = LinkedHashMap<String, GroupAggregate>()
            for (list in lists) {
                val (gid, gname) = list.sidebarGroup ?: continue
                val existing = grouped[gid]
                if (existing == null) {
                    grouped[gid] = GroupAggregate(
                        name = gname,
                        updatedAt = list.updatedAt,
                        sourceListId = list.id,
                        items = mutableListOf(list),
                    )
                } else {
                    existing.items.add(list)
                    if (list.updatedAt > existing.updatedAt ||
                        (list.updatedAt == existing.updatedAt && list.id < existing.sourceListId)
                    ) {
                        existing.name = gname
                        existing.updatedAt = list.updatedAt
                        existing.sourceListId = list.id
                    }
                }
            }

            val orderIndex = HashMap<String, Int>(prefs.groupOrder.size)
            prefs.groupOrder.forEachIndexed { idx, gid ->
                orderIndex[gid] = idx
            }

            return grouped.entries
                .map { (gid, agg) ->
                    val ranks = prefs.listOrderByGroup[gid].orEmpty().withIndex().associate { it.value to it.index }
                    ListGroupBucket(
                        group = TodoListGroupRef(id = gid, name = agg.name),
                        lists = agg.items.sortedWith(compareBy<TodoListItem> { ranks[it.id] ?: Int.MAX_VALUE }
                            .thenBy { it.value.title.lowercase() }),
                        isCollapsed = prefs.collapsedGroupIds.contains(gid),
                    )
                }
                .sortedWith { lhs, rhs ->
                    val lIdx = orderIndex[lhs.group.id]
                    val rIdx = orderIndex[rhs.group.id]
                    when {
                        lIdx != null && rIdx != null -> lIdx.compareTo(rIdx)
                        lIdx != null -> -1
                        rIdx != null -> 1
                        else -> {
                            val nameCmp = lhs.group.name.lowercase().compareTo(rhs.group.name.lowercase())
                            if (nameCmp != 0) nameCmp else lhs.group.id.compareTo(rhs.group.id)
                        }
                    }
                }
        }

        private fun normalizeId(raw: String?): String? =
            raw?.trim()?.takeIf { it.isNotEmpty() }

        private fun normalizeOrder(ids: List<String>): List<String> {
            val seen = HashSet<String>()
            val result = ArrayList<String>(ids.size)
            for (raw in ids) {
                val normalized = normalizeId(raw) ?: continue
                if (seen.add(normalized)) {
                    result.add(normalized)
                }
            }
            return result
        }
    }
}
