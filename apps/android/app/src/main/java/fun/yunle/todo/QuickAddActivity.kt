package `fun`.yunle.todo

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.ui.theme.TodoTheme

class QuickAddActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val repository = (application as TodoApplication).repository
        val (initialTitle, initialNote) = extractSharedText(intent)

        setContent {
            TodoTheme {
                QuickAddOverlay(
                    repository = repository,
                    initialTitle = initialTitle,
                    initialNote = initialNote,
                    onDismiss = { finish() },
                )
            }
        }
    }

    private fun extractSharedText(intent: Intent?): Pair<String, String> {
        if (intent?.action != Intent.ACTION_SEND) return "" to ""
        val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
        if (sharedText.isEmpty()) return subject to ""
        val lines = sharedText.lines().map { it.trim() }.filter { it.isNotEmpty() }
        return when {
            subject.isNotEmpty() -> subject to sharedText
            lines.size > 1 -> lines.first() to lines.drop(1).joinToString("\n")
            else -> sharedText to ""
        }
    }
}

@Composable
private fun QuickAddOverlay(
    repository: TodoRepository,
    initialTitle: String,
    initialNote: String,
    onDismiss: () -> Unit,
) {
    val snapshot by repository.snapshot.collectAsState()
    var title by remember { mutableStateOf(initialTitle) }
    var note by remember { mutableStateOf(initialNote) }
    var dueToday by remember { mutableStateOf(true) }
    var important by remember { mutableStateOf(false) }
    var selectedListId by remember { mutableStateOf<String?>(null) }
    val focusRequester = remember { FocusRequester() }

    LaunchedEffect(Unit) {
        focusRequester.requestFocus()
    }

    fun saveAndClose() {
        val trimmed = title.trim()
        if (trimmed.isEmpty()) return
        repository.createTask(
            title = trimmed,
            listId = selectedListId,
            important = important,
            dueDateKey = if (dueToday) TodoDateUtils.todayKey() else null,
            noteText = note.takeIf { it.isNotBlank() },
        )
        onDismiss()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onDismiss,
            )
            .imePadding()
            .navigationBarsPadding(),
        contentAlignment = Alignment.BottomCenter,
    ) {
        Surface(
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
            color = MaterialTheme.colorScheme.surface,
            tonalElevation = 4.dp,
            shadowElevation = 12.dp,
            modifier = Modifier
                .fillMaxWidth()
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = {},
                ),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = "快速添加",
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    )
                    IconButton(onClick = onDismiss, modifier = Modifier.size(32.dp)) {
                        Icon(
                            painter = painterResource(R.drawable.ic_close),
                            contentDescription = "关闭",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }

                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    placeholder = { Text("准备做什么？") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { saveAndClose() }),
                    modifier = Modifier
                        .fillMaxWidth()
                        .focusRequester(focusRequester),
                )

                if (note.isNotEmpty()) {
                    OutlinedTextField(
                        value = note,
                        onValueChange = { note = it },
                        label = { Text("备注") },
                        maxLines = 3,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                QuickAddChipsRow(
                    lists = snapshot.lists,
                    dueToday = dueToday,
                    important = important,
                    selectedListId = selectedListId,
                    onToggleToday = { dueToday = !dueToday },
                    onToggleImportant = { important = !important },
                    onSelectList = { id -> selectedListId = if (selectedListId == id) null else id },
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                ) {
                    Button(
                        onClick = { saveAndClose() },
                        enabled = title.trim().isNotEmpty(),
                    ) {
                        Text("保存待办")
                    }
                }
            }
        }
    }
}

@Composable
private fun QuickAddChipsRow(
    lists: List<TodoListItem>,
    dueToday: Boolean,
    important: Boolean,
    selectedListId: String?,
    onToggleToday: () -> Unit,
    onToggleImportant: () -> Unit,
    onSelectList: (String) -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        FilterChip(
            selected = dueToday,
            onClick = onToggleToday,
            label = { Text("今天") },
        )
        FilterChip(
            selected = important,
            onClick = onToggleImportant,
            label = { Text("重要") },
        )
        lists.forEach { list ->
            FilterChip(
                selected = selectedListId == list.id,
                onClick = { onSelectList(list.id) },
                label = { Text(list.value.title) },
            )
        }
    }
}
