package `fun`.yunle.todo.data.model

sealed interface SidebarItem {
    val id: String
    data class Group(override val id: String) : SidebarItem
    data class ListItem(override val id: String) : SidebarItem

    val key: String
        get() = when (this) {
            is Group -> "group:$id"
            is ListItem -> "list:$id"
        }

    companion object {
        fun fromKey(key: String): SidebarItem? {
            val id = key.substringAfter(':', "").takeIf { it.isNotBlank() } ?: return null
            return when (key.substringBefore(':')) {
                "group" -> Group(id)
                "list" -> ListItem(id)
                else -> null
            }
        }
    }
}

data class SidebarTarget(val groupId: String?, val before: SidebarItem?)
data class SidebarDrop(val target: SidebarTarget, val marker: SidebarItem, val edge: Edge) {
    enum class Edge { BEFORE, AFTER, INSIDE }
}

class ListSidebar(lists: List<TodoListItem>, prefs: ListGroupPreferences) {
    val groups = ListGroupPreferences.buildBuckets(lists, prefs)
    val groupsById = groups.associateBy { it.group.id }
    val listsById = lists.associateBy { it.id }
    private val members = groups.associate { bucket ->
        bucket.group.id to bucket.lists.map { SidebarItem.ListItem(it.id) }
    }
    val roots: List<SidebarItem> = buildList {
        val remaining = linkedSetOf<SidebarItem>()
        groups.mapTo(remaining) { SidebarItem.Group(it.group.id) }
        lists.filter { it.sidebarGroup == null }
            .sortedBy { it.value.title.lowercase() }
            .mapTo(remaining) { SidebarItem.ListItem(it.id) }
        for (item in prefs.rootOrder) if (remaining.remove(item)) add(item)
        addAll(remaining)
    }
    val rows: List<SidebarItem> = buildList {
        for (item in roots) {
            add(item)
            if (item is SidebarItem.Group && groupsById[item.id]?.isCollapsed == false) {
                addAll(members.getValue(item.id))
            }
        }
    }

    fun parent(item: SidebarItem): String? =
        if (item is SidebarItem.ListItem) listsById[item.id]?.sidebarGroup?.id else null

    fun siblings(groupId: String?): List<SidebarItem>? = if (groupId == null) roots else members[groupId]

    fun movedOrder(source: SidebarItem, target: SidebarTarget): List<SidebarItem>? {
        if (source == target.before || (source is SidebarItem.Group && target.groupId != null)) return null
        if (source !in siblings(parent(source)).orEmpty()) return null
        val current = siblings(target.groupId) ?: return null
        val next = current.toMutableList()
        next.remove(source)
        val index = target.before?.let { next.indexOf(it) } ?: next.size
        if (index < 0) return null
        next.add(index, source)
        return next.takeUnless { it == current }
    }

    fun step(item: SidebarItem, delta: Int): SidebarTarget? {
        if (delta != -1 && delta != 1) return null
        val group = parent(item)
        val siblings = siblings(group) ?: return null
        val index = siblings.indexOf(item)
        if (index < 0 || index + delta !in siblings.indices) return null
        return SidebarTarget(group, if (delta < 0) siblings[index - 1] else siblings.getOrNull(index + 2))
    }

    fun afterGroup(groupId: String): SidebarTarget =
        SidebarTarget(null, roots.getOrNull(roots.indexOf(SidebarItem.Group(groupId)) + 1))

    fun drop(source: SidebarItem, hover: SidebarItem, fraction: Float): SidebarDrop? {
        val parent = parent(hover)
        if (source is SidebarItem.Group && source.id == parent) return null
        if (hover is SidebarItem.Group && source is SidebarItem.ListItem && fraction in 0.3f..0.7f) {
            return SidebarDrop(SidebarTarget(hover.id, null), hover, SidebarDrop.Edge.INSIDE)
        }
        // The bottom edge of the last child is a full-width, top-level gap.
        val outside = parent != null && (source is SidebarItem.Group ||
            (fraction > 0.78f && members[parent]?.lastOrNull() == hover))
        if (source == hover && !outside) return null
        val groupId = if (outside) null else parent
        val anchor = if (outside) SidebarItem.Group(parent) else hover
        if (!outside && fraction < 0.5f) {
            return SidebarDrop(SidebarTarget(groupId, anchor), hover, SidebarDrop.Edge.BEFORE)
        }
        val siblings = siblings(groupId) ?: return null
        val index = siblings.indexOf(anchor)
        if (index < 0) return null
        val marker = if (anchor is SidebarItem.Group && groupsById[anchor.id]?.isCollapsed == false) {
            members[anchor.id]?.lastOrNull() ?: anchor
        } else {
            anchor
        }
        return SidebarDrop(SidebarTarget(groupId, siblings.getOrNull(index + 1)), marker, SidebarDrop.Edge.AFTER)
    }
}
