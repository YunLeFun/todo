package `fun`.yunle.todo.data.model

import org.json.JSONArray
import org.json.JSONObject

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
        return ListGroupPreferences(
            collapsedGroupIds = collapsedGroupIds - normalized,
            groupOrder = groupOrder.filterNot { it == normalized },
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
        return copy(groupOrder = incoming + trailing)
    }

    fun toJson(): String =
        JSONObject().apply {
            put("collapsedGroupIds", JSONArray(collapsedGroupIds.sorted()))
            put("groupOrder", JSONArray(groupOrder))
        }.toString()

    companion object {
        fun fromJson(raw: String?): ListGroupPreferences {
            if (raw.isNullOrBlank()) return ListGroupPreferences()
            val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return ListGroupPreferences()
            val collapsed = buildSet {
                val arr = obj.optJSONArray("collapsedGroupIds")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        normalizeId(arr.optString(i))?.let { add(it) }
                    }
                }
            }
            val orderList = buildList {
                val arr = obj.optJSONArray("groupOrder")
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        add(arr.optString(i))
                    }
                }
            }
            return ListGroupPreferences(
                collapsedGroupIds = collapsed,
                groupOrder = normalizeOrder(orderList),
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
                val gid = list.value.groupId?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                val gname = list.value.groupName?.trim()?.takeIf { it.isNotEmpty() } ?: continue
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
                    ListGroupBucket(
                        group = TodoListGroupRef(id = gid, name = agg.name),
                        lists = agg.items.sortedBy { it.value.title.lowercase() },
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
