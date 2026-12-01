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
import androidx.compose.runtime.mutableIntStateOf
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
    private var incomingTitle by mutableStateOf("")
    private var incomingNote by mutableStateOf("")
    private var incomingRevision by mutableIntStateOf(0)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val repository = (application as TodoApplication).repository
        applyIncomingIntent(intent)

        setContent {
            TodoTheme {
                QuickAddOverlay(
                    repository = repository,
                    initialTitle = incomingTitle,
                    initialNote = incomingNote,
                    incomingRevision = incomingRevision,
                    onDismiss = { finish() },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        applyIncomingIntent(intent)
    }

    private fun applyIncomingIntent(intent: Intent?) {
        val (title, note) = extractSharedText(intent)
        incomingTitle = title
        incomingNote = note
        incomingRevision += 1
    }

    private fun extractSharedText(intent: Intent?): Pair<String, String> {
        if (intent?.action != Intent.ACTION_SEND) return "" to ""
        val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
        if (sharedText.isEmpty()) {
            return clampTitleWithOverflowNote(subject, "")
        }
        val lines = sharedText.lines().map { it.trim() }.filter { it.isNotEmpty() }
        return when {
            subject.isNotEmpty() -> clampTitleWithOverflowNote(subject, sharedText)
            lines.size > 1 -> clampTitleWithOverflowNote(lines.first(), lines.drop(1).joinToString("\n"))
            else -> clampTitleWithOverflowNote(sharedText, "")
        }
    }

    private fun clampTitleWithOverflowNote(rawTitle: String, existingNote: String): Pair<String, String> {
        val trimmed = rawTitle.trim()
        val count = trimmed.codePointCount(0, trimmed.length)
        if (count <= TodoRepository.MAX_TITLE_LENGTH) {
            return trimmed to existingNote
        }
        val endOffset = trimmed.offsetByCodePoints(0, TodoRepository.MAX_TITLE_LENGTH)
        val shortTitle = trimmed.substring(0, endOffset).trimEnd()
        val combinedNote = if (existingNote.isBlank()) trimmed else "$trimmed\n\n$existingNote"
        return shortTitle to combinedNote
    }
}

@Composable
private fun QuickAddOverlay(
    repository: TodoRepository,
    initialTitle: String,
    initialNote: String,
    incomingRevision: Int,
    onDismiss: () -> Unit,
) {
    val snapshot by repository.snapshot.collectAsState()
    var title by remember(incomingRevision) { mutableStateOf(initialTitle) }
    var note by remember(incomingRevision) { mutableStateOf(initialNote) }
    var dueToday by remember { mutableStateOf(true) }
    var important by remember { mutableStateOf(false) }
    var selectedListId by remember { mutableStateOf<String?>(null) }
    var saveError by remember(incomingRevision) { mutableStateOf<String?>(null) }
    val focusRequester = remember { FocusRequester() }

    LaunchedEffect(incomingRevision) {
        focusRequester.requestFocus()
    }

    val trimmedTitle = title.trim()
    val titleLength = trimmedTitle.codePointCount(0, trimmedTitle.length)
    val titleTooLong = titleLength > TodoRepository.MAX_TITLE_LENGTH

    fun saveAndClose() {
        if (trimmedTitle.isEmpty()) return
        if (titleTooLong) {
            saveError = "标题最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符（当前 $titleLength）"
            return
        }
        val created = repository.createTask(
            title = trimmedTitle,
            listId = selectedListId,
            important = important,
            dueDateKey = if (dueToday) TodoDateUtils.todayKey() else null,
            noteText = note.takeIf { it.isNotBlank() },
        )
        if (created == null) {
            saveError = "保存待办失败，请检查标题长度或内容"
            return
        }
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
                    onValueChange = {
                        title = it
                        saveError = null
                    },
                    placeholder = { Text("准备做什么？") },
                    isError = titleTooLong || saveError != null,
                    supportingText = when {
                        titleTooLong -> {
                            { Text("标题最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符（当前 $titleLength）") }
                        }
                        saveError != null -> {
                            { Text(saveError!!) }
                        }
                        else -> null
                    },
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
                        enabled = trimmedTitle.isNotEmpty() && !titleTooLong,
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
