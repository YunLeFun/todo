package `fun`.yunle.todo.ui

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.config.TodoConfig
import `fun`.yunle.todo.data.model.TodoSortMode
import `fun`.yunle.todo.data.model.TodoTagHelper.TaskViewMode

internal class TaskViewState(
    private val prefs: SharedPreferences,
    uid: String,
    private val route: String,
) {
    private val key = "${TodoConfig.DATABASE_NAME}:${uid.length}:$uid:$route"
    val shared = route.startsWith("shared:")
    val modes = TodoSortMode.entries.filter { !shared || (it != TodoSortMode.DEFAULT && it != TodoSortMode.MANUAL) }

    var group by mutableStateOf(TaskViewMode.fromWire(prefs.getString("$key:group", prefs.getString(route, null))))
        private set
    var sort by mutableStateOf(
        modes.firstOrNull { it.key == prefs.getString("$key:sort", null) }
            ?: if (shared) TodoSortMode.UPDATED else TodoSortMode.DEFAULT,
    )
        private set
    var ignoreOrganizing by mutableStateOf(prefs.getBoolean("$key:ignoreOrganizing", true))
        private set

    fun selectGroup(mode: TaskViewMode) {
        group = mode
        save()
    }

    fun selectSort(mode: TodoSortMode) {
        sort = mode
        save()
    }

    fun toggleIgnoreOrganizing() {
        ignoreOrganizing = !ignoreOrganizing
        save()
    }

    private fun save() {
        prefs.edit()
            .putString("$key:group", group.wireValue)
            .putString("$key:sort", sort.key)
            .putBoolean("$key:ignoreOrganizing", ignoreOrganizing)
            .remove(route) // Retire the old device-wide group on the first explicit edit.
            .apply()
    }
}

@Composable
internal fun rememberTaskViewState(uid: String?, route: String): TaskViewState {
    val context = LocalContext.current
    return remember(context, uid, route) {
        val prefs = context.getSharedPreferences("yunle_todo_view_modes", Context.MODE_PRIVATE)
        TaskViewState(prefs, uid ?: TodoConfig.LOCAL_UID, route)
    }
}

@Composable
internal fun TaskViewMenu(
    state: TaskViewState,
    planned: Boolean = false,
    reorderUnavailableReason: String? = null,
) {
    var expanded by remember(state) { mutableStateOf(false) }
    val grouped = !planned && state.group == TaskViewMode.BY_TAG
    val isUpdatedSort = state.sort == TodoSortMode.UPDATED
    val ignoreHint = if (isUpdatedSort) {
        if (state.shared) "修改标签、指派或日期不影响排序" else "修改清单、标签或日期不影响排序"
    } else {
        "仅「最近更新」排序下生效"
    }
    val active = grouped || state.sort != (if (state.shared) TodoSortMode.UPDATED else TodoSortMode.DEFAULT) ||
        (isUpdatedSort && !state.ignoreOrganizing)
    Box {
        IconButton(onClick = { expanded = true }, modifier = Modifier.testTag("task_view_menu")) {
            Icon(
                painterResource(R.drawable.ic_sort),
                contentDescription = "分组与排序",
                tint = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(20.dp),
            )
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }, modifier = Modifier.width(264.dp)) {
            if (!planned) {
                MenuHeading("分组")
                TaskViewOption("平铺", "task_group_flat", !grouped) { state.selectGroup(TaskViewMode.FLAT) }
                TaskViewOption("按标签", "task_group_by_tag", grouped) { state.selectGroup(TaskViewMode.BY_TAG) }
                HorizontalDivider()
            }
            MenuHeading(if (planned || grouped) "组内排序" else "排序方式")
            state.modes.forEach { mode ->
                TaskViewOption(mode.label, "task_sort_${mode.key}", mode == state.sort) { state.selectSort(mode) }
                if (mode == TodoSortMode.MANUAL && mode == state.sort) {
                    Text(
                        reorderUnavailableReason ?: "点待办旁的上下箭头调整顺序。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 8.dp),
                    )
                }
            }
            HorizontalDivider()
            DropdownMenuItem(
                enabled = isUpdatedSort,
                modifier = Modifier.testTag("task_ignore_organizing").semantics {
                    role = Role.Checkbox
                    toggleableState = ToggleableState(state.ignoreOrganizing)
                },
                text = {
                    Column {
                        Text("忽略整理操作")
                        Text(
                            ignoreHint,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                trailingIcon = {
                    Checkbox(
                        checked = state.ignoreOrganizing,
                        onCheckedChange = null,
                        enabled = isUpdatedSort,
                    )
                },
                onClick = state::toggleIgnoreOrganizing,
            )
        }
    }
}

@Composable
private fun MenuHeading(label: String) {
    Text(
        label, style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
    )
}

@Composable
private fun TaskViewOption(label: String, id: String, checked: Boolean, onClick: () -> Unit) {
    val color = if (checked) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
    DropdownMenuItem(
        text = { Text(label, color = color) },
        trailingIcon = {
            if (checked) Icon(painterResource(R.drawable.ic_check), null, Modifier.size(16.dp), tint = color)
        },
        modifier = Modifier.testTag(id).semantics { selected = checked },
        onClick = onClick,
    )
}
