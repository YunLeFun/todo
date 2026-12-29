package `fun`.yunle.todo.widget

import android.appwidget.AppWidgetManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.util.SizeF
import android.widget.RemoteViews
import androidx.glance.ExperimentalGlanceApi
import androidx.glance.GlanceId
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.compose
import `fun`.yunle.todo.R
import `fun`.yunle.todo.TodoApplication
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.data.TodoUiSnapshot
import `fun`.yunle.todo.data.model.StartupViewPreferences
import `fun`.yunle.todo.data.model.TodoStatus
import `fun`.yunle.todo.data.model.TodoTaskItem
import java.time.LocalDate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentSkipListMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull

internal data class TodoListRenderInput(
    val snapshot: TodoUiSnapshot,
    val config: TodoListWidgetConfig,
    val query: WidgetTaskQueryResult,
    val canSync: Boolean,
    val today: LocalDate,
    val guardRejected: AtomicBoolean = AtomicBoolean(false),
)

internal data class MyDayRenderInput(
    val snapshot: TodoUiSnapshot,
    val config: MyDayWidgetConfig,
    val query: WidgetTaskQueryResult,
    val today: LocalDate,
    val guardRejected: AtomicBoolean = AtomicBoolean(false),
)

internal data class QuickAddRenderInput(
    val config: QuickAddWidgetConfig,
    val resolvedView: ResolvedWidgetView,
)

private data class WidgetTaskFingerprint(
    val id: String,
    val title: String,
    val status: TodoStatus,
    val isImportant: Boolean,
    val dueDateKey: String?,
    val checklistDone: Int,
    val checklistTotal: Int,
    val listName: String?,
    val hasNote: Boolean,
)

private data class WidgetRenderFingerprint(
    val kind: WidgetKind,
    val activeUid: String,
    val sizeKey: String,
    val uiModeNight: Int,
    val todayIso: String,
    val canSync: Boolean,
    val configKey: Any,
    val view: ResolvedWidgetView,
    val totalActiveCount: Int,
    val activeTasks: List<WidgetTaskFingerprint>,
    val completedTasks: List<WidgetTaskFingerprint>,
)

private data class PreparedWidgetRender(
    val fingerprint: WidgetRenderFingerprint,
    val widget: GlanceAppWidget,
    val guardRejected: AtomicBoolean? = null,
)

private enum class RenderOutcome {
    SUCCESS,
    SKIPPED_INVALID,
    STALE_ACCOUNT,
    FAILED,
}

internal class DirectWidgetBatch(
    val job: Job,
    private val remainingIds: MutableSet<Int>,
    private val failedIds: MutableSet<Int>,
    val retryPersistFailed: AtomicBoolean = AtomicBoolean(false),
) {
    fun idsNeedingRetry(): List<Int> = (remainingIds + failedIds).distinct()

    fun failedIdsSnapshot(): List<Int> = failedIds.distinct()
}

object TodoWidgetUpdater {
    private const val TAG = "TodoWidgetUpdater"
    private const val DIRECT_COMPOSE_TIMEOUT_MS = 5_000L
    private const val ENQUEUE_RETRY_TIMEOUT_MS = 1_000L
    internal const val BROADCAST_DEADLINE_MS = 8_000L

    private val updaterScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    // Glance 1.1.1 runComposition() launches recomposition and RemoteViewsRoot.copy() as sibling
    // coroutines inheriting the caller dispatcher; confining compose() to a single thread prevents
    // ConcurrentModificationException on RemoteViewsRoot.children.
    private val glanceComposeDispatcher = Dispatchers.Default.limitedParallelism(1)
    private val updateMutex = Mutex()
    private val refreshRequestLock = Any()
    private val ownershipLock = Any()
    private var pendingFullRefresh = false
    private var pendingForceRefresh = false
    private var refreshGeneration = 0L
    private val completedGeneration = AtomicLong(0L)
    private val completedGenerationFlow = MutableStateFlow(0L)
    private val completedBatchOutcomes = ConcurrentSkipListMap<Long, Boolean>()
    private val evictedMaxBatchGen = AtomicLong(0L)
    private val resizeSequence = AtomicLong(0L)
    private val activeFullRefreshJob = AtomicReference<Job?>(null)
    private val activeDirectJobs: MutableSet<Job> = ConcurrentHashMap.newKeySet()
    private val managedSessionWidgetIds: MutableSet<Int> = ConcurrentHashMap.newKeySet()
    private val verifiedOwnedWidgetIds = ConcurrentHashMap<Int, WidgetKind>()
    private val latestResizeGeneration = ConcurrentHashMap<Int, Long>()
    private val lastRenderedFingerprints = ConcurrentHashMap<Int, WidgetRenderFingerprint>()
    private val lastDisplayedUidByWidgetId = ConcurrentHashMap<Int, String>()

    internal var directComposeOverride: (
        suspend (GlanceAppWidget, Context, GlanceId, Bundle) -> RemoteViews?
    )? = null

    private fun enqueueFullRefreshRequest(force: Boolean): Long = synchronized(refreshRequestLock) {
        if (force) {
            pendingForceRefresh = true
        }
        pendingFullRefresh = true
        refreshGeneration += 1L
        refreshGeneration
    }

    private fun drainNextFullRefreshBatch(): Pair<Long, Boolean>? = synchronized(refreshRequestLock) {
        if (!pendingFullRefresh) {
            return@synchronized null
        }
        pendingFullRefresh = false
        val forcePass = pendingForceRefresh
        pendingForceRefresh = false
        refreshGeneration to forcePass
    }

    private fun hasPendingFullRefresh(): Boolean = synchronized(refreshRequestLock) {
        pendingFullRefresh
    }

    private fun advanceCompletedGeneration(gen: Long) {
        val updated = completedGeneration.updateAndGet { maxOf(it, gen) }
        completedGenerationFlow.update { maxOf(it, updated) }
    }

    private fun recordBatchCompletion(batchMaxGen: Long, retryPersisted: Boolean) {
        completedBatchOutcomes[batchMaxGen] = retryPersisted
        while (completedBatchOutcomes.size > 64) {
            val evicted = completedBatchOutcomes.pollFirstEntry() ?: break
            evictedMaxBatchGen.updateAndGet { maxOf(it, evicted.key) }
        }
        advanceCompletedGeneration(batchMaxGen)
    }

    private fun readActiveUidSafely(appContext: Context): String? {
        val result = runCatching {
            (appContext.applicationContext as? TodoApplication)?.repository?.snapshot?.value?.activeUid
        }
        val err = result.exceptionOrNull()
        if (err is CancellationException) throw err
        return result.getOrNull()
    }

    private fun latestRefreshGeneration(): Long = synchronized(refreshRequestLock) {
        refreshGeneration
    }

    fun clearCache(appWidgetId: Int) {
        if (appWidgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
            synchronized(ownershipLock) {
                lastRenderedFingerprints.remove(appWidgetId)
                managedSessionWidgetIds.remove(appWidgetId)
                verifiedOwnedWidgetIds.remove(appWidgetId)
                latestResizeGeneration.remove(appWidgetId)
                lastDisplayedUidByWidgetId.remove(appWidgetId)
            }
        }
    }

    internal fun clearAllCaches() {
        synchronized(ownershipLock) {
            lastRenderedFingerprints.clear()
            managedSessionWidgetIds.clear()
            verifiedOwnedWidgetIds.clear()
            latestResizeGeneration.clear()
            lastDisplayedUidByWidgetId.clear()
        }
        completedBatchOutcomes.clear()
        evictedMaxBatchGen.set(0L)
    }

    internal fun seedDisplayedUidForTest(appWidgetId: Int, uid: String) {
        synchronized(ownershipLock) {
            lastDisplayedUidByWidgetId[appWidgetId] = uid
        }
    }

    internal fun markManagedSessionObserved(appWidgetId: Int) {
        if (appWidgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
            synchronized(ownershipLock) {
                managedSessionWidgetIds.add(appWidgetId)
                lastRenderedFingerprints.remove(appWidgetId)
                lastDisplayedUidByWidgetId.remove(appWidgetId)
            }
        }
    }

    internal fun isManagedSessionObserved(appWidgetId: Int): Boolean =
        appWidgetId in managedSessionWidgetIds

    internal fun nextResizeGeneration(validIds: List<Int>): Long {
        val gen = resizeSequence.incrementAndGet()
        for (appWidgetId in validIds) {
            if (appWidgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
                latestResizeGeneration.merge(appWidgetId, gen, ::maxOf)
            }
        }
        return gen
    }

    private suspend fun enqueueIdsBounded(appContext: Context, kind: WidgetKind, ids: List<Int>): Boolean {
        val ok = withTimeoutOrNull(ENQUEUE_RETRY_TIMEOUT_MS) {
            WidgetRefreshScheduler.enqueueForIds(appContext, kind, ids)
        } ?: false
        if (!ok) {
            Log.w(TAG, "Timed out or failed enqueueing widget retry for kind=$kind ids=$ids")
        }
        return ok
    }

    private suspend fun enqueueAllBounded(appContext: Context): Boolean {
        val ok = withTimeoutOrNull(ENQUEUE_RETRY_TIMEOUT_MS) {
            WidgetRefreshScheduler.enqueueAll(appContext)
        } ?: false
        if (!ok) {
            Log.w(TAG, "Timed out or failed enqueueing full widget retry")
        }
        return ok
    }

    internal suspend fun awaitIdle() {
        while (true) {
            val fullJob = activeFullRefreshJob.get()
            if (fullJob != null && fullJob.isActive) {
                fullJob.join()
                continue
            }
            // Kotlin's toList() assumes a one-element collection still has a first
            // element. A job can finish between the size check and iteration.
            val directJobs = activeDirectJobs.toCollection(ArrayList())
            if (directJobs.isNotEmpty()) {
                for (job in directJobs) {
                    job.join()
                }
                continue
            }
            if (
                completedGeneration.get() >= latestRefreshGeneration() &&
                !hasPendingFullRefresh() &&
                activeDirectJobs.isEmpty() &&
                !updateMutex.isLocked
            ) {
                break
            }
            updateMutex.withLock { }
        }
    }

    private fun launchTrackedDirectJob(block: suspend () -> Unit): Job {
        val job = updaterScope.launch(start = CoroutineStart.LAZY) {
            block()
        }
        activeDirectJobs.add(job)
        job.invokeOnCompletion { activeDirectJobs.remove(job) }
        job.start()
        return job
    }

    private fun receiverClassFor(kind: WidgetKind): Class<out GlanceAppWidgetReceiver> = when (kind) {
        WidgetKind.LIST -> TodoListWidgetReceiver::class.java
        WidgetKind.MY_DAY -> MyDayWidgetReceiver::class.java
        WidgetKind.QUICK_ADD -> QuickAddWidgetReceiver::class.java
    }

    suspend fun updateAll(context: Context, force: Boolean = false) {
        val appContext = context.applicationContext
        val targetGen = enqueueFullRefreshRequest(force)
        // Callers only wait on the application-owned completion signal; cancelling the caller
        // (e.g. QuickAdd 2s timeout) does not abort the shared refresh pass or drop pending requests.
        ensureFullRefreshRunning(appContext)
        completedGenerationFlow.first { it >= targetGen }
    }

    suspend fun updateAllBounded(
        context: Context,
        force: Boolean = false,
        timeoutMs: Long = BROADCAST_DEADLINE_MS - 1_500L,
    ): Boolean {
        val appContext = context.applicationContext
        val targetGen = enqueueFullRefreshRequest(force)
        val completed = withTimeoutOrNull(timeoutMs) {
            ensureFullRefreshRunning(appContext)
            completedGenerationFlow.first { it >= targetGen }
            true
        } ?: false
        val coveringBatchOk = completed &&
            targetGen > evictedMaxBatchGen.get() &&
            (completedBatchOutcomes.ceilingEntry(targetGen)?.value == true)
        if (!coveringBatchOk) {
            enqueueAllBounded(appContext)
            return false
        }
        return true
    }

    private fun ensureFullRefreshRunning(appContext: Context): Job {
        while (true) {
            val existing = activeFullRefreshJob.get()
            if (existing != null && existing.isActive) {
                return existing
            }
            val newJob = updaterScope.launch(start = CoroutineStart.LAZY) {
                var currentBatchGen = 0L
                try {
                    updateMutex.withLock {
                        val appWidgetManager = AppWidgetManager.getInstance(appContext)
                        val glanceManager = GlanceAppWidgetManager(appContext)
                        while (true) {
                            val batch = drainNextFullRefreshBatch() ?: break
                            currentBatchGen = batch.first
                            val forcePass = batch.second
                            val failedByKind = linkedMapOf<WidgetKind, MutableList<Int>>()
                            var queryFailed = false
                            for (kind in WidgetKind.entries) {
                                val component = ComponentName(appContext, receiverClassFor(kind))
                                val appWidgetIds = try {
                                    appWidgetManager.getAppWidgetIds(component)
                                } catch (err: CancellationException) {
                                    throw err
                                } catch (err: Throwable) {
                                    Log.w(TAG, "Failed to query widget IDs for kind=$kind", err)
                                    clearVerifiedWidgetsOfKind(appContext, appWidgetManager, kind)
                                    queryFailed = true
                                    continue
                                }

                                for (appWidgetId in appWidgetIds.distinct()) {
                                    val outcome = renderAndPushWidget(
                                        appContext = appContext,
                                        appWidgetManager = appWidgetManager,
                                        glanceManager = glanceManager,
                                        appWidgetId = appWidgetId,
                                        kind = kind,
                                        optionsOverride = null,
                                        force = forcePass,
                                        enumeratedOwned = true,
                                    )
                                    if (outcome == RenderOutcome.FAILED) {
                                        failedByKind.getOrPut(kind) { mutableListOf() }.add(appWidgetId)
                                    }
                                }
                            }
                            var retryPersisted = true
                            if (queryFailed) {
                                retryPersisted = enqueueAllBounded(appContext)
                            } else {
                                for ((kind, failedIds) in failedByKind) {
                                    if (failedIds.isNotEmpty() && !enqueueIdsBounded(appContext, kind, failedIds)) {
                                        retryPersisted = false
                                    }
                                }
                            }
                            recordBatchCompletion(currentBatchGen, retryPersisted)
                        }
                    }
                } finally {
                    if (currentBatchGen > 0L && completedGeneration.get() < currentBatchGen) {
                        // Ensure waiters never spin if this batch exited early via cancellation or error.
                        recordBatchCompletion(currentBatchGen, retryPersisted = false)
                    }
                    activeFullRefreshJob.compareAndSet(coroutineContext[Job], null)
                    if (hasPendingFullRefresh()) {
                        ensureFullRefreshRunning(appContext)
                    }
                }
            }
            if (activeFullRefreshJob.compareAndSet(existing, newJob)) {
                newJob.start()
                return newJob
            }
            newJob.cancel()
        }
    }

    suspend fun updateWidget(
        context: Context,
        appWidgetId: Int,
        kind: WidgetKind,
        optionsOverride: Bundle? = null,
        force: Boolean = true,
    ) {
        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            updateAll(context, force = force)
            return
        }
        val appContext = context.applicationContext
        val resizeGen = if (optionsOverride != null) nextResizeGeneration(listOf(appWidgetId)) else null
        val job = launchTrackedDirectJob {
            updateMutex.withLock {
                val appWidgetManager = AppWidgetManager.getInstance(appContext)
                val glanceManager = GlanceAppWidgetManager(appContext)
                val outcome = renderAndPushWidget(
                    appContext = appContext,
                    appWidgetManager = appWidgetManager,
                    glanceManager = glanceManager,
                    appWidgetId = appWidgetId,
                    kind = kind,
                    optionsOverride = optionsOverride,
                    force = force,
                    resizeGeneration = resizeGen,
                )
                if (outcome == RenderOutcome.FAILED || outcome == RenderOutcome.STALE_ACCOUNT) {
                    if (!enqueueIdsBounded(appContext, kind, listOf(appWidgetId))) {
                        enqueueFullRefreshRequest(force = true)
                        ensureFullRefreshRunning(appContext)
                    }
                }
            }
        }
        job.join()
    }

    suspend fun updateAppWidgetIds(
        context: Context,
        kind: WidgetKind,
        appWidgetIds: IntArray,
        optionsOverride: Bundle? = null,
        force: Boolean = true,
    ) {
        val validIds = appWidgetIds.filter { it != AppWidgetManager.INVALID_APPWIDGET_ID }.distinct()
        if (validIds.isEmpty()) return
        val appContext = context.applicationContext
        val resizeGen = if (optionsOverride != null) nextResizeGeneration(validIds) else null
        val batch = launchWidgetIdsUpdate(
            appContext = appContext,
            kind = kind,
            validIds = validIds,
            optionsOverride = optionsOverride,
            force = force,
            enqueueRetryOnFailure = true,
            resizeGeneration = resizeGen,
        )
        batch.job.join()
    }

    internal fun launchWidgetIdsUpdate(
        appContext: Context,
        kind: WidgetKind,
        validIds: List<Int>,
        optionsOverride: Bundle? = null,
        force: Boolean = true,
        enqueueRetryOnFailure: Boolean = true,
        resizeGeneration: Long? = null,
    ): DirectWidgetBatch {
        val remainingIds = ConcurrentHashMap.newKeySet<Int>().apply { addAll(validIds) }
        val failedIds = ConcurrentHashMap.newKeySet<Int>()
        val retryPersistFailed = AtomicBoolean(false)
        val job = launchTrackedDirectJob {
            updateMutex.withLock {
                val appWidgetManager = AppWidgetManager.getInstance(appContext)
                val glanceManager = GlanceAppWidgetManager(appContext)
                for (appWidgetId in validIds) {
                    val outcome = renderAndPushWidget(
                        appContext = appContext,
                        appWidgetManager = appWidgetManager,
                        glanceManager = glanceManager,
                        appWidgetId = appWidgetId,
                        kind = kind,
                        optionsOverride = optionsOverride,
                        force = force,
                        resizeGeneration = resizeGeneration,
                    )
                    if (outcome == RenderOutcome.FAILED || outcome == RenderOutcome.STALE_ACCOUNT) {
                        failedIds.add(appWidgetId)
                    }
                    remainingIds.remove(appWidgetId)
                }
                if (enqueueRetryOnFailure && failedIds.isNotEmpty()) {
                    if (!enqueueIdsBounded(appContext, kind, failedIds.toList())) {
                        retryPersistFailed.set(true)
                    }
                }
            }
        }
        return DirectWidgetBatch(
            job = job,
            remainingIds = remainingIds,
            failedIds = failedIds,
            retryPersistFailed = retryPersistFailed,
        )
    }

    internal suspend fun refreshIdsFromWorker(
        appContext: Context,
        kind: WidgetKind,
        appWidgetIds: List<Int>,
    ): Boolean {
        val validIds = appWidgetIds.filter { it != AppWidgetManager.INVALID_APPWIDGET_ID }.distinct()
        if (validIds.isEmpty()) return true
        return updateMutex.withLock {
            val appWidgetManager = AppWidgetManager.getInstance(appContext)
            val glanceManager = GlanceAppWidgetManager(appContext)
            var allSucceeded = true
            for (appWidgetId in validIds) {
                val outcome = renderAndPushWidget(
                    appContext = appContext,
                    appWidgetManager = appWidgetManager,
                    glanceManager = glanceManager,
                    appWidgetId = appWidgetId,
                    kind = kind,
                    optionsOverride = null,
                    force = true,
                )
                if (outcome == RenderOutcome.FAILED || outcome == RenderOutcome.STALE_ACCOUNT) {
                    allSucceeded = false
                }
            }
            allSucceeded
        }
    }

    internal suspend fun refreshAllFromWorker(appContext: Context): Boolean {
        return updateMutex.withLock {
            val appWidgetManager = AppWidgetManager.getInstance(appContext)
            val glanceManager = GlanceAppWidgetManager(appContext)
            var attempt = 0
            while (true) {
                var sawFailed = false
                var sawStaleAccount = false
                for (kind in WidgetKind.entries) {
                    val component = ComponentName(appContext, receiverClassFor(kind))
                    val appWidgetIds = try {
                        appWidgetManager.getAppWidgetIds(component)
                    } catch (err: CancellationException) {
                        throw err
                    } catch (err: Throwable) {
                        Log.w(TAG, "Failed to query widget IDs for kind=$kind", err)
                        clearVerifiedWidgetsOfKind(appContext, appWidgetManager, kind)
                        sawFailed = true
                        continue
                    }

                    for (appWidgetId in appWidgetIds.distinct()) {
                        val outcome = renderAndPushWidget(
                            appContext = appContext,
                            appWidgetManager = appWidgetManager,
                            glanceManager = glanceManager,
                            appWidgetId = appWidgetId,
                            kind = kind,
                            optionsOverride = null,
                            force = true,
                            enumeratedOwned = true,
                        )
                        when (outcome) {
                            RenderOutcome.FAILED -> sawFailed = true
                            RenderOutcome.STALE_ACCOUNT -> sawStaleAccount = true
                            else -> Unit
                        }
                    }
                }
                if (sawStaleAccount && attempt == 0) {
                    attempt += 1
                    continue
                }
                return@withLock !sawFailed && !sawStaleAccount
            }
            @Suppress("UNREACHABLE_CODE")
            false
        }
    }

    private fun buildSizeKey(options: Bundle): String {
        val sizes: List<SizeF>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            runCatching {
                options.getParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES, SizeF::class.java)
            }.getOrNull()
        } else {
            @Suppress("DEPRECATION")
            runCatching {
                options.getParcelableArrayList<SizeF>(AppWidgetManager.OPTION_APPWIDGET_SIZES)
            }.getOrNull()
        }
        val sizesPart = sizes
            ?.takeIf { it.isNotEmpty() }
            ?.joinToString(",") { "${it.width}x${it.height}" }
            .orEmpty()
        val minW = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0)
        val minH = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 0)
        val maxW = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 0)
        val maxH = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0)
        return "$minW,$minH,$maxW,$maxH|$sizesPart"
    }

    private fun TodoTaskItem.toFingerprint(
        snapshot: TodoUiSnapshot,
        showListBadge: Boolean,
    ): WidgetTaskFingerprint = WidgetTaskFingerprint(
        id = id,
        title = value.title,
        status = value.status,
        isImportant = value.isImportant,
        dueDateKey = value.dueDateKey,
        checklistDone = value.checklistDone,
        checklistTotal = value.checklistTotal,
        listName = if (showListBadge) snapshot.listTitleById(value.listId) else null,
        hasNote = !value.body?.content.isNullOrBlank(),
    )

    private fun prepareWidgetRender(
        appContext: Context,
        appWidgetId: Int,
        kind: WidgetKind,
        options: Bundle,
    ): PreparedWidgetRender? {
        val app = appContext.applicationContext as? TodoApplication ?: return null
        val snapshot = app.repository.snapshot.value
        val today = LocalDate.now()
        val uiModeNight = appContext.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        val sizeKey = buildSizeKey(options)

        return when (kind) {
            WidgetKind.QUICK_ADD -> {
                val config = WidgetPrefsStore.getQuickAddConfig(appContext, appWidgetId)
                val view = resolveWidgetView(
                    snapshot = snapshot,
                    filterKey = config.filterKey,
                    today = today,
                )
                val fingerprint = WidgetRenderFingerprint(
                    kind = kind,
                    activeUid = snapshot.activeUid,
                    sizeKey = sizeKey,
                    uiModeNight = uiModeNight,
                    todayIso = "",
                    canSync = false,
                    configKey = config,
                    view = view,
                    totalActiveCount = 0,
                    activeTasks = emptyList(),
                    completedTasks = emptyList(),
                )
                PreparedWidgetRender(
                    fingerprint = fingerprint,
                    widget = QuickAddWidget(
                        QuickAddRenderInput(
                            config = config,
                            resolvedView = view,
                        ),
                    ),
                )
            }

            WidgetKind.LIST -> {
                val config = WidgetPrefsStore.getListConfig(appContext, appWidgetId)
                val myDayDisplayMode = StartupViewPreferences(
                    appContext.getSharedPreferences(StartupViewPreferences.PREFS_NAME, Context.MODE_PRIVATE),
                ).getMyDayDisplayMode()
                val query = queryTasksForWidget(
                    snapshot = snapshot,
                    filterKey = config.filterKey,
                    showCompleted = config.showCompleted,
                    sortMode = config.sortMode,
                    today = today,
                    myDayDisplayMode = myDayDisplayMode,
                )
                val canSync = app.authManager.snapshot.value.status == AuthStatus.AUTHENTICATED
                val fingerprint = WidgetRenderFingerprint(
                    kind = kind,
                    activeUid = snapshot.activeUid,
                    sizeKey = sizeKey,
                    uiModeNight = uiModeNight,
                    todayIso = today.toString(),
                    canSync = canSync,
                    configKey = config,
                    view = query.view,
                    totalActiveCount = query.totalActiveCount,
                    activeTasks = query.activeTasks.map { it.toFingerprint(snapshot, query.view.showListBadge) },
                    completedTasks = query.completedTasks.map { it.toFingerprint(snapshot, query.view.showListBadge) },
                )
                val guardRejected = AtomicBoolean(false)
                PreparedWidgetRender(
                    fingerprint = fingerprint,
                    widget = TodoListWidget(
                        TodoListRenderInput(
                            snapshot = snapshot,
                            config = config,
                            query = query,
                            canSync = canSync,
                            today = today,
                            guardRejected = guardRejected,
                        ),
                    ),
                    guardRejected = guardRejected,
                )
            }

            WidgetKind.MY_DAY -> {
                val config = WidgetPrefsStore.getMyDayConfig(appContext, appWidgetId)
                val myDayDisplayMode = StartupViewPreferences(
                    appContext.getSharedPreferences(StartupViewPreferences.PREFS_NAME, Context.MODE_PRIVATE),
                ).getMyDayDisplayMode()
                val query = queryTasksForWidget(
                    snapshot = snapshot,
                    filterKey = "today",
                    showCompleted = config.showCompleted,
                    sortMode = config.sortMode,
                    today = today,
                    myDayDisplayMode = myDayDisplayMode,
                )
                val fingerprint = WidgetRenderFingerprint(
                    kind = kind,
                    activeUid = snapshot.activeUid,
                    sizeKey = sizeKey,
                    uiModeNight = uiModeNight,
                    todayIso = today.toString(),
                    canSync = false,
                    configKey = config,
                    view = query.view,
                    totalActiveCount = query.totalActiveCount,
                    activeTasks = query.activeTasks.map { it.toFingerprint(snapshot, showListBadge = true) },
                    completedTasks = query.completedTasks.map { it.toFingerprint(snapshot, showListBadge = true) },
                )
                val guardRejected = AtomicBoolean(false)
                PreparedWidgetRender(
                    fingerprint = fingerprint,
                    widget = MyDayWidget(
                        MyDayRenderInput(
                            snapshot = snapshot,
                            config = config,
                            query = query,
                            today = today,
                            guardRejected = guardRejected,
                        ),
                    ),
                    guardRejected = guardRejected,
                )
            }
        }
    }

    internal fun placeholderLayoutFor(kind: WidgetKind): Int = when (kind) {
        WidgetKind.MY_DAY -> R.layout.widget_loading_my_day
        WidgetKind.QUICK_ADD -> R.layout.widget_loading_quick_add
        WidgetKind.LIST -> R.layout.widget_loading
    }

    private fun clearVerifiedWidgetsOfKind(
        appContext: Context,
        appWidgetManager: AppWidgetManager,
        kind: WidgetKind,
    ) {
        val idsToClear = synchronized(ownershipLock) {
            verifiedOwnedWidgetIds.entries
                .filter { it.value == kind }
                .map { it.key }
        }
        for (appWidgetId in idsToClear) {
            pushNeutralPlaceholder(appContext, appWidgetManager, appWidgetId, kind)
        }
    }

    private fun pushNeutralPlaceholder(
        appContext: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        kind: WidgetKind,
    ): Boolean = runCatching {
        appWidgetManager.updateAppWidget(
            appWidgetId,
            RemoteViews(appContext.packageName, placeholderLayoutFor(kind)),
        )
        synchronized(ownershipLock) {
            lastRenderedFingerprints.remove(appWidgetId)
            lastDisplayedUidByWidgetId.remove(appWidgetId)
        }
        true
    }.getOrDefault(false)

    @OptIn(ExperimentalGlanceApi::class)
    private suspend fun renderAndPushWidget(
        appContext: Context,
        appWidgetManager: AppWidgetManager,
        glanceManager: GlanceAppWidgetManager,
        appWidgetId: Int,
        kind: WidgetKind,
        optionsOverride: Bundle?,
        force: Boolean,
        resizeGeneration: Long? = null,
        enumeratedOwned: Boolean = false,
    ): RenderOutcome {
        if (optionsOverride != null && resizeGeneration != null) {
            val latest = latestResizeGeneration[appWidgetId]
            if (latest != null && resizeGeneration < latest) {
                return RenderOutcome.SUCCESS
            }
        }

        val previousDisplayedUid = lastDisplayedUidByWidgetId[appWidgetId]
        var sawStaleAccount = false

        fun clearDisplayedIfAccountUnknownOrChanged() {
            if (sawStaleAccount || previousDisplayedUid == null || appWidgetId in managedSessionWidgetIds) {
                pushNeutralPlaceholder(appContext, appWidgetManager, appWidgetId, kind)
                return
            }
            val currentUid = readActiveUidSafely(appContext)
            if (currentUid == null || previousDisplayedUid != currentUid) {
                pushNeutralPlaceholder(appContext, appWidgetManager, appWidgetId, kind)
            }
        }

        val info = try {
            appWidgetManager.getAppWidgetInfo(appWidgetId)
        } catch (err: CancellationException) {
            throw err
        } catch (err: Throwable) {
            Log.w(TAG, "Failed to query AppWidgetInfo for kind=$kind id=$appWidgetId", err)
            if (enumeratedOwned || verifiedOwnedWidgetIds[appWidgetId] == kind) {
                clearDisplayedIfAccountUnknownOrChanged()
            }
            return RenderOutcome.FAILED
        }
        val expectedComponent = ComponentName(appContext, receiverClassFor(kind))
        if (info == null || info.provider != expectedComponent) {
            if (info == null) {
                lastRenderedFingerprints.remove(appWidgetId)
                managedSessionWidgetIds.remove(appWidgetId)
                verifiedOwnedWidgetIds.remove(appWidgetId)
                latestResizeGeneration.remove(appWidgetId)
                lastDisplayedUidByWidgetId.remove(appWidgetId)
            } else {
                Log.w(TAG, "Ignoring widget id=$appWidgetId with mismatched provider=${info.provider} expected=$expectedComponent")
            }
            return RenderOutcome.SKIPPED_INVALID
        }
        verifiedOwnedWidgetIds[appWidgetId] = kind

        val glanceId = try {
            glanceManager.getGlanceIdBy(appWidgetId)
        } catch (err: CancellationException) {
            throw err
        } catch (err: Throwable) {
            val recheck = runCatching { appWidgetManager.getAppWidgetInfo(appWidgetId) }
            if (recheck.isSuccess && recheck.getOrNull() == null) {
                lastRenderedFingerprints.remove(appWidgetId)
                managedSessionWidgetIds.remove(appWidgetId)
                verifiedOwnedWidgetIds.remove(appWidgetId)
                latestResizeGeneration.remove(appWidgetId)
                lastDisplayedUidByWidgetId.remove(appWidgetId)
                return RenderOutcome.SKIPPED_INVALID
            }
            Log.w(TAG, "Failed to resolve GlanceId for kind=$kind id=$appWidgetId", err)
            clearDisplayedIfAccountUnknownOrChanged()
            return RenderOutcome.FAILED
        }

        val options = if (optionsOverride != null) {
            optionsOverride
        } else {
            try {
                appWidgetManager.getAppWidgetOptions(appWidgetId) ?: Bundle()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                Log.w(TAG, "Failed to read options for kind=$kind id=$appWidgetId", err)
                clearDisplayedIfAccountUnknownOrChanged()
                return RenderOutcome.FAILED
            }
        }

        if (appContext.applicationContext !is TodoApplication) {
            return RenderOutcome.SKIPPED_INVALID
        }

        for (attempt in 0 until 2) {
            val prepared = try {
                prepareWidgetRender(
                    appContext = appContext,
                    appWidgetId = appWidgetId,
                    kind = kind,
                    options = options,
                )
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                Log.w(TAG, "Failed to prepare render input for kind=$kind id=$appWidgetId", err)
                clearDisplayedIfAccountUnknownOrChanged()
                return RenderOutcome.FAILED
            } ?: run {
                clearDisplayedIfAccountUnknownOrChanged()
                return RenderOutcome.FAILED
            }

            if (
                attempt == 0 &&
                !force &&
                appWidgetId !in managedSessionWidgetIds &&
                lastRenderedFingerprints[appWidgetId] == prepared.fingerprint
            ) {
                return RenderOutcome.SUCCESS
            }

            val remoteViews = try {
                val override = directComposeOverride
                if (override != null) {
                    withTimeout(DIRECT_COMPOSE_TIMEOUT_MS) {
                        override(prepared.widget, appContext, glanceId, options)
                    }
                } else {
                    withContext(glanceComposeDispatcher) {
                        withTimeout(DIRECT_COMPOSE_TIMEOUT_MS) {
                            prepared.widget.compose(
                                context = appContext,
                                id = glanceId,
                                options = options,
                            )
                        }
                    }
                }
            } catch (err: CancellationException) {
                if (err is TimeoutCancellationException) {
                    Log.w(TAG, "Direct compose timed out for kind=$kind id=$appWidgetId")
                    null
                } else {
                    throw err
                }
            } catch (err: Throwable) {
                Log.w(TAG, "Direct compose failed for kind=$kind id=$appWidgetId", err)
                null
            }

            val activeUidNow = readActiveUidSafely(appContext)
            val uidChangedDuringCompose = activeUidNow == null || activeUidNow != prepared.fingerprint.activeUid
            if (remoteViews == null) {
                if (!uidChangedDuringCompose && directComposeOverride == null && attempt == 0) {
                    continue
                }
                lastRenderedFingerprints.remove(appWidgetId)
                if (uidChangedDuringCompose) {
                    sawStaleAccount = true
                }
                clearDisplayedIfAccountUnknownOrChanged()
                return RenderOutcome.FAILED
            }

            val rejectedByGuard = prepared.guardRejected?.get() == true
            if (rejectedByGuard || uidChangedDuringCompose) {
                // Clear any stale account content immediately before retrying so previous-account
                // tasks never remain visible during the retry compose window.
                pushNeutralPlaceholder(appContext, appWidgetManager, appWidgetId, kind)
                enqueueFullRefreshRequest(force = false)
                ensureFullRefreshRunning(appContext)
                sawStaleAccount = true
                if (attempt == 0) {
                    continue
                }
                return RenderOutcome.FAILED
            }

            val pushed = try {
                appWidgetManager.updateAppWidget(appWidgetId, remoteViews)
                true
            } catch (err: Throwable) {
                Log.w(TAG, "updateAppWidget failed for kind=$kind id=$appWidgetId", err)
                false
            }
            if (!pushed) {
                lastRenderedFingerprints.remove(appWidgetId)
                clearDisplayedIfAccountUnknownOrChanged()
                return RenderOutcome.FAILED
            }

            val isManaged = synchronized(ownershipLock) {
                if (appWidgetId !in managedSessionWidgetIds) {
                    lastDisplayedUidByWidgetId[appWidgetId] = prepared.fingerprint.activeUid
                    false
                } else {
                    lastDisplayedUidByWidgetId.remove(appWidgetId)
                    true
                }
            }
            val activeUidAfter = readActiveUidSafely(appContext)
            if (activeUidAfter != null && activeUidAfter == prepared.fingerprint.activeUid) {
                synchronized(ownershipLock) {
                    if (!isManaged && appWidgetId !in managedSessionWidgetIds) {
                        lastRenderedFingerprints[appWidgetId] = prepared.fingerprint
                    } else {
                        lastRenderedFingerprints.remove(appWidgetId)
                    }
                }
                return RenderOutcome.SUCCESS
            }

            // Active account changed while updateAppWidget() was publishing; clear immediately.
            pushNeutralPlaceholder(appContext, appWidgetManager, appWidgetId, kind)
            enqueueFullRefreshRequest(force = false)
            ensureFullRefreshRunning(appContext)
            sawStaleAccount = true
            if (attempt == 0) {
                continue
            }
            return RenderOutcome.FAILED
        }

        clearDisplayedIfAccountUnknownOrChanged()
        return RenderOutcome.FAILED
    }
}

private val widgetReceiverScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

internal fun BroadcastReceiver.dispatchDirectWidgetUpdate(
    context: Context,
    kind: WidgetKind,
    appWidgetIds: IntArray,
    optionsOverride: Bundle? = null,
    claimBroadcastPendingResult: Boolean = true,
) {
    val validIds = appWidgetIds.filter { it != AppWidgetManager.INVALID_APPWIDGET_ID }.distinct()
    if (validIds.isEmpty()) return
    val resizeGen = if (optionsOverride != null) {
        TodoWidgetUpdater.nextResizeGeneration(validIds)
    } else {
        null
    }
    val appContext = context.applicationContext
    val pendingResult = if (claimBroadcastPendingResult) goAsync() else null
    // Launch the actual work on the application-owned updaterScope so finishing the broadcast
    // pendingResult at the deadline never cancels an in-flight widget refresh.
    val batch = TodoWidgetUpdater.launchWidgetIdsUpdate(
        appContext = appContext,
        kind = kind,
        validIds = validIds,
        optionsOverride = optionsOverride,
        force = true,
        enqueueRetryOnFailure = true,
        resizeGeneration = resizeGen,
    )
    if (pendingResult == null) return
    widgetReceiverScope.launch {
        try {
            val finished = withTimeoutOrNull(TodoWidgetUpdater.BROADCAST_DEADLINE_MS - 1_500L) {
                batch.job.join()
                true
            } ?: false
            if (!finished || batch.retryPersistFailed.get()) {
                val retryIds = if (!finished) batch.idsNeedingRetry() else batch.failedIdsSnapshot()
                if (retryIds.isNotEmpty()) {
                    val enqueued = withTimeoutOrNull(1_000L) {
                        WidgetRefreshScheduler.enqueueForIds(appContext, kind, retryIds)
                    } ?: false
                    if (!enqueued) {
                        Log.w("TodoWidgetUpdater", "Failed to persist retry before finishing broadcast for kind=$kind ids=$retryIds")
                    }
                }
            }
        } finally {
            pendingResult.finish()
        }
    }
}
