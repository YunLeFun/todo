package `fun`.yunle.todo.ui

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.R
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.model.OptionalPatch
import `fun`.yunle.todo.data.model.TodoJson
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.TodoTaskItem
import `fun`.yunle.todo.ui.theme.ImportantAmber

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskDetailSheet(
    task: TodoTaskItem,
    lists: List<TodoListItem>,
    onDismiss: () -> Unit,
    onSave: (
        title: String,
        completed: Boolean,
        important: Boolean,
        listId: OptionalPatch<String?>,
        dueDateKey: OptionalPatch<String?>,
        noteText: OptionalPatch<String?>,
    ) -> Unit,
    onDelete: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var title by remember(task.id, task.version) { mutableStateOf(task.value.title) }
    var completed by remember(task.id, task.version) { mutableStateOf(task.value.isCompleted) }
    var important by remember(task.id, task.version) { mutableStateOf(task.value.isImportant) }
    var selectedListId by remember(task.id, task.version) { mutableStateOf(task.value.listId) }
    var selectedDueDate by remember(task.id, task.version) { mutableStateOf(task.value.dueDateKey) }
    var noteText by remember(task.id, task.version) {
        mutableStateOf(TodoJson.extractPlainTextNote(task.value.body))
    }

    val todayKey = remember { TodoDateUtils.todayKey() }
    val tomorrowKey = remember { TodoDateUtils.tomorrowKey() }
    val nextMondayKey = remember { TodoDateUtils.nextMondayKey() }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = MaterialTheme.colorScheme.surface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = { completed = !completed }) {
                        Icon(
                            painter = painterResource(
                                if (completed) R.drawable.ic_checkbox_checked else R.drawable.ic_checkbox_unchecked,
                            ),
                            contentDescription = if (completed) "标记为未完成" else "标记为已完成",
                            tint = androidx.compose.ui.graphics.Color.Unspecified,
                            modifier = Modifier.size(24.dp),
                        )
                    }
                    Text(
                        text = if (completed) "已完成" else "待办详情",
                        style = MaterialTheme.typography.titleMedium,
                    )
                }

                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = { important = !important }) {
                        Icon(
                            painter = painterResource(
                                if (important) R.drawable.ic_star else R.drawable.ic_star_outline,
                            ),
                            contentDescription = "重要",
                            tint = if (important) ImportantAmber else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(22.dp),
                        )
                    }
                    IconButton(onClick = onDelete) {
                        Icon(
                            painter = painterResource(R.drawable.ic_delete),
                            contentDescription = "删除待办",
                            tint = MaterialTheme.colorScheme.error,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }

            OutlinedTextField(
                value = title,
                onValueChange = { title = it },
                label = { Text("标题") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "截止日期",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterChip(
                        selected = selectedDueDate == todayKey,
                        onClick = { selectedDueDate = if (selectedDueDate == todayKey) null else todayKey },
                        label = { Text("今天") },
                    )
                    FilterChip(
                        selected = selectedDueDate == tomorrowKey,
                        onClick = { selectedDueDate = if (selectedDueDate == tomorrowKey) null else tomorrowKey },
                        label = { Text("明天") },
                    )
                    FilterChip(
                        selected = selectedDueDate == nextMondayKey,
                        onClick = { selectedDueDate = if (selectedDueDate == nextMondayKey) null else nextMondayKey },
                        label = { Text("下周") },
                    )
                    FilterChip(
                        selected = selectedDueDate == null,
                        onClick = { selectedDueDate = null },
                        label = { Text("无截止") },
                    )
                }
            }

            if (lists.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "所属清单",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        FilterChip(
                            selected = selectedListId == null,
                            onClick = { selectedListId = null },
                            label = { Text("收件箱") },
                        )
                        lists.forEach { list ->
                            FilterChip(
                                selected = selectedListId == list.id,
                                onClick = { selectedListId = list.id },
                                label = { Text(list.value.title) },
                            )
                        }
                    }
                }
            }

            OutlinedTextField(
                value = noteText,
                onValueChange = { noteText = it },
                label = { Text("备注") },
                minLines = 3,
                maxLines = 6,
                modifier = Modifier.fillMaxWidth(),
            )

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = onDismiss) {
                    Text("取消")
                }
                Spacer(Modifier.size(8.dp))
                Button(
                    onClick = {
                        onSave(
                            title,
                            completed,
                            important,
                            OptionalPatch.Set(selectedListId),
                            OptionalPatch.Set(selectedDueDate),
                            OptionalPatch.Set(noteText),
                        )
                    },
                    enabled = title.trim().isNotEmpty(),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.primary,
                    ),
                ) {
                    Text("保存")
                }
            }
            Spacer(Modifier.height(4.dp))
        }
    }
}
