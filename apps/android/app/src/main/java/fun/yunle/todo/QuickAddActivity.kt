package `fun`.yunle.todo

import android.content.Context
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import `fun`.yunle.todo.data.TodoDateUtils
import `fun`.yunle.todo.data.TodoRepository
import `fun`.yunle.todo.data.model.TodoListItem
import `fun`.yunle.todo.data.model.quickAddLists
import `fun`.yunle.todo.ui.theme.TodoTheme
import `fun`.yunle.todo.widget.TodoWidgetUpdater

data class QuickAddDefaults(
    val inMyDay: Boolean = true,
    val dueToday: Boolean = true,
    val important: Boolean = false,
    val listId: String? = null,
)

class QuickAddActivity : ComponentActivity() {
    private var incomingTitle by mutableStateOf("")
    private var incomingNote by mutableStateOf("")
    private var incomingDefaults by mutableStateOf(QuickAddDefaults())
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
            incomingDefaults = resolveDefaultsForFilterKey(intent?.getStringExtra(EXTRA_DEFAULT_FILTER_KEY))
        }

        setContent {
            TodoTheme {
                QuickAddOverlay(
                    repository = repository,
                    initialTitle = incomingTitle,
                    initialNote = incomingNote,
                    initialDefaults = incomingDefaults,
                    incomingRevision = incomingRevision,
                    currentRevision = { incomingRevision },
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
        incomingDefaults = resolveDefaultsForFilterKey(intent?.getStringExtra(EXTRA_DEFAULT_FILTER_KEY))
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

    companion object {
        const val EXTRA_DEFAULT_FILTER_KEY = "extra_default_filter_key"

        fun resolveDefaultsForFilterKey(filterKey: String?): QuickAddDefaults = when {
            filterKey.isNullOrBlank() || filterKey == "today" ->
                QuickAddDefaults(inMyDay = true, dueToday = true, important = false, listId = null)
            filterKey == "planned" ->
                QuickAddDefaults(inMyDay = false, dueToday = true, important = false, listId = null)
            filterKey == "important" ->
                QuickAddDefaults(inMyDay = false, dueToday = false, important = true, listId = null)
            filterKey == "inbox" || filterKey == "all" ->
                QuickAddDefaults(inMyDay = false, dueToday = false, important = false, listId = null)
            filterKey.startsWith("list:") -> {
                val id = filterKey.removePrefix("list:").trim()
                QuickAddDefaults(inMyDay = false, dueToday = false, important = false, listId = id.ifEmpty { null })
            }
            else -> QuickAddDefaults()
        }

        fun createIntent(
            context: Context,
            filterKey: String? = null,
            actionTag: String? = null,
        ): Intent = Intent(context, QuickAddActivity::class.java).apply {
            if (!actionTag.isNullOrBlank()) {
                action = "fun.yunle.todo.action.QUICK_ADD.$actionTag"
            }
            if (!filterKey.isNullOrBlank()) {
                putExtra(EXTRA_DEFAULT_FILTER_KEY, filterKey)
            }
        }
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
    initialDefaults: QuickAddDefaults,
    incomingRevision: Int,
    currentRevision: () -> Int,
    onDismiss: () -> Unit,
) {
    val snapshot by repository.snapshot.collectAsState()
    var committed by rememberSaveable(incomingRevision) { mutableStateOf(false) }
    val draftKey = rememberSaveable(incomingRevision) { java.util.UUID.randomUUID().toString() }
    val restored = remember(draftKey, committed) {
        if (committed) {
            "" to ""
        } else {
            QuickAddDraftStore.getOrInit(draftKey, initialTitle, initialNote)
        }
    }
    var title by remember(draftKey) { mutableStateOf(restored.first) }
    var note by remember(draftKey) { mutableStateOf(restored.second) }
    var inMyDay by rememberSaveable(incomingRevision) { mutableStateOf(initialDefaults.inMyDay) }
    var dueToday by rememberSaveable(incomingRevision) { mutableStateOf(initialDefaults.dueToday) }
    var important by rememberSaveable(incomingRevision) { mutableStateOf(initialDefaults.important) }
    var selectedListId by rememberSaveable(incomingRevision) { mutableStateOf(initialDefaults.listId) }
    var saveError by remember(incomingRevision) { mutableStateOf<String?>(null) }
    val isSaving = committed
    val focusRequester = remember { FocusRequester() }
    val context = LocalContext.current

    LaunchedEffect(incomingRevision) {
        if (!committed) {
            focusRequester.requestFocus()
        }
    }

    LaunchedEffect(committed, incomingRevision) {
        if (!committed) return@LaunchedEffect
        val savedRevision = incomingRevision
        try {
            TodoWidgetUpdater.updateAllBounded(
                context = context,
                timeoutMs = 2_000L,
            )
        } finally {
            if (currentRevision() == savedRevision) {
                onDismiss()
            }
        }
    }

    val trimmedTitle = title.trim()
    val titleLength = trimmedTitle.codePointCount(0, trimmedTitle.length)
    val titleTooLong = titleLength > TodoRepository.MAX_TITLE_LENGTH
    val todayKey = TodoDateUtils.todayKey()
    val dueDateKey = if (dueToday) todayKey else null
    val myDayDate = if (inMyDay) todayKey else null
    val effectiveListId = selectedListId?.takeIf { id -> snapshot.lists.any { it.id == id } }
    val recordTooLarge = remember(trimmedTitle, note, effectiveListId, important, dueDateKey) {
        TodoRepository.exceedsRecordSizeLimit(
            title = trimmedTitle,
            noteText = note.takeIf { it.isNotBlank() },
            listId = effectiveListId,
            important = important,
            dueDateKey = dueDateKey,
        )
    }

    fun dismissAndClear() {
        QuickAddDraftStore.remove(draftKey)
        onDismiss()
    }

    fun saveAndClose() {
        if (committed || trimmedTitle.isEmpty()) return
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
            listId = effectiveListId,
            important = important,
            dueDateKey = dueDateKey,
            myDayDate = myDayDate,
            noteText = note.takeIf { it.isNotBlank() },
        )
        if (created == null) {
            saveError = "保存待办失败，请检查标题与备注大小"
            return
        }
        QuickAddDraftStore.remove(draftKey)
        committed = true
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
                    enabled = !isSaving,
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
                        enabled = !isSaving,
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
                    lists = remember(snapshot.lists, snapshot.tasks) { quickAddLists(snapshot.lists, snapshot.tasks) },
                    enabled = !isSaving,
                    inMyDay = inMyDay,
                    dueToday = dueToday,
                    important = important,
                    selectedListId = effectiveListId,
                    onToggleMyDay = { inMyDay = !inMyDay },
                    onToggleToday = { dueToday = !dueToday },
                    onToggleImportant = { important = !important },
                    onSelectList = { id -> selectedListId = if (effectiveListId == id) null else id },
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                ) {
                    Button(
                        onClick = { saveAndClose() },
                        enabled = !isSaving && trimmedTitle.isNotEmpty() && !titleTooLong && !recordTooLarge,
                    ) {
                        Text(if (isSaving) "保存中…" else "保存待办")
                    }
                }
            }
        }
    }
}

@Composable
private fun QuickAddChipsRow(
    lists: List<TodoListItem>,
    enabled: Boolean,
    inMyDay: Boolean,
    dueToday: Boolean,
    important: Boolean,
    selectedListId: String?,
    onToggleMyDay: () -> Unit,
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
            enabled = enabled,
            selected = inMyDay,
            onClick = onToggleMyDay,
            label = { Text("我的一天") },
        )
        FilterChip(
            enabled = enabled,
            selected = dueToday,
            onClick = onToggleToday,
            label = { Text("今天截止") },
        )
        FilterChip(
            enabled = enabled,
            selected = important,
            onClick = onToggleImportant,
            label = { Text("重要") },
        )
        lists.forEach { list ->
            FilterChip(
                enabled = enabled,
                selected = selectedListId == list.id,
                onClick = { onSelectList(list.id) },
                label = { Text(list.value.title) },
            )
        }
    }
}
