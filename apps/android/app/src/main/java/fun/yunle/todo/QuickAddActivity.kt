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
import androidx.compose.runtime.saveable.rememberSaveable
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
        if (savedInstanceState == null) {
            applyIncomingIntent(intent)
        } else {
            val (title, note) = extractSharedText(intent)
            incomingTitle = title
            incomingNote = note
        }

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
        val sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
        val subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()?.trim().orEmpty()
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

internal object QuickAddDraftStore {
    private const val MAX_ENTRIES = 8
    private val drafts = object : LinkedHashMap<String, Pair<String, String>>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Pair<String, String>>?): Boolean =
            size > MAX_ENTRIES
    }

    @Synchronized
    fun getOrInit(key: String, initialTitle: String, initialNote: String): Pair<String, String> =
        drafts[key] ?: (initialTitle to initialNote).also { drafts[key] = it }

    @Synchronized
    fun put(key: String, title: String, note: String) {
        drafts[key] = title to note
    }

    @Synchronized
    fun remove(key: String) {
        drafts.remove(key)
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
    val draftKey = rememberSaveable(incomingRevision) { java.util.UUID.randomUUID().toString() }
    val restored = remember(draftKey) {
        QuickAddDraftStore.getOrInit(draftKey, initialTitle, initialNote)
    }
    var title by remember(draftKey) { mutableStateOf(restored.first) }
    var note by remember(draftKey) { mutableStateOf(restored.second) }
    var dueToday by rememberSaveable(incomingRevision) { mutableStateOf(true) }
    var important by rememberSaveable(incomingRevision) { mutableStateOf(false) }
    var selectedListId by rememberSaveable(incomingRevision) { mutableStateOf<String?>(null) }
    var saveError by remember(incomingRevision) { mutableStateOf<String?>(null) }
    val focusRequester = remember { FocusRequester() }

    LaunchedEffect(incomingRevision) {
        focusRequester.requestFocus()
    }

    val trimmedTitle = title.trim()
    val titleLength = trimmedTitle.codePointCount(0, trimmedTitle.length)
    val titleTooLong = titleLength > TodoRepository.MAX_TITLE_LENGTH
    val dueDateKey = if (dueToday) TodoDateUtils.todayKey() else null
    val recordTooLarge = remember(trimmedTitle, note, selectedListId, important, dueDateKey) {
        TodoRepository.exceedsRecordSizeLimit(
            title = trimmedTitle,
            noteText = note.takeIf { it.isNotBlank() },
            listId = selectedListId,
            important = important,
            dueDateKey = dueDateKey,
        )
    }

    fun dismissAndClear() {
        QuickAddDraftStore.remove(draftKey)
        onDismiss()
    }

    fun saveAndClose() {
        if (trimmedTitle.isEmpty()) return
        if (titleTooLong) {
            saveError = "标题最多 ${TodoRepository.MAX_TITLE_LENGTH} 个字符（当前 $titleLength）"
            return
        }
        if (recordTooLarge) {
            saveError = "待办与备注合计超过 64 KB 上限，请精简后再保存"
            return
        }
        val created = repository.createTask(
            title = trimmedTitle,
            listId = selectedListId,
            important = important,
            dueDateKey = dueDateKey,
            noteText = note.takeIf { it.isNotBlank() },
        )
        if (created == null) {
            saveError = "保存待办失败，请检查标题与备注大小"
            return
        }
        dismissAndClear()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = ::dismissAndClear,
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
                    IconButton(onClick = ::dismissAndClear, modifier = Modifier.size(32.dp)) {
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
                    onValueChange = { nextTitle ->
                        title = nextTitle
                        QuickAddDraftStore.put(draftKey, nextTitle, note)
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

                if (note.isNotEmpty() || recordTooLarge) {
                    OutlinedTextField(
                        value = note,
                        onValueChange = { nextNote ->
                            note = nextNote
                            QuickAddDraftStore.put(draftKey, title, nextNote)
                            saveError = null
                        },
                        label = { Text("备注") },
                        isError = recordTooLarge,
                        supportingText = if (recordTooLarge) {
                            { Text("待办与备注超过 64 KB，请精简后再保存") }
                        } else {
                            null
                        },
                        maxLines = 4,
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
                        enabled = trimmedTitle.isNotEmpty() && !titleTooLong && !recordTooLarge,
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
