package `fun`.yunle.todo.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.await
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope

class WidgetRefreshWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val kind = inputData.getString(KEY_KIND)?.let { name ->
            WidgetKind.entries.firstOrNull { it.name == name }
        }
        val ids = inputData.getIntArray(KEY_APP_WIDGET_IDS)
            ?.filter { it != AppWidgetManager.INVALID_APPWIDGET_ID }
            ?.distinct()
            .orEmpty()

        val ok = if (kind != null && ids.isNotEmpty()) {
            TodoWidgetUpdater.refreshIdsFromWorker(applicationContext, kind, ids)
        } else {
            TodoWidgetUpdater.refreshAllFromWorker(applicationContext)
        }

        return when {
            ok -> Result.success()
            runAttemptCount < MAX_RETRY_ATTEMPTS -> Result.retry()
            else -> Result.failure()
        }
    }

    companion object {
        const val KEY_KIND = "widget_kind"
        const val KEY_APP_WIDGET_IDS = "app_widget_ids"
        const val MAX_RETRY_ATTEMPTS = 3
    }
}

object WidgetRefreshScheduler {
    private const val TAG = "WidgetRefreshScheduler"
    private const val WORK_NAME_ALL = "yunle_todo_widget_refresh_all"

    internal var testEnqueueObserver: ((kind: WidgetKind?, appWidgetIds: List<Int>) -> Unit)? = null
    internal var testEnqueueOverride: (suspend (kind: WidgetKind?, appWidgetIds: List<Int>) -> Boolean)? = null

    fun uniqueWorkNameForAll(): String = WORK_NAME_ALL

    fun uniqueWorkNameForWidget(kind: WidgetKind, appWidgetId: Int): String =
        "yunle_todo_widget_refresh_${kind.name}_$appWidgetId"

    suspend fun enqueueForIds(context: Context, kind: WidgetKind, appWidgetIds: List<Int>): Boolean {
        val validIds = appWidgetIds
            .filter { it != AppWidgetManager.INVALID_APPWIDGET_ID }
            .distinct()
        if (validIds.isEmpty()) return true

        testEnqueueObserver?.invoke(kind, validIds)
        val override = testEnqueueOverride
        if (override != null) {
            return override(kind, validIds)
        }

        val appContext = context.applicationContext
        val workManager = try {
            WorkManager.getInstance(appContext)
        } catch (err: CancellationException) {
            throw err
        } catch (err: Throwable) {
            Log.w(TAG, "Failed to obtain WorkManager for kind=$kind ids=$validIds", err)
            return false
        }

        return coroutineScope {
            validIds.map { appWidgetId ->
                async {
                    val request = OneTimeWorkRequestBuilder<WidgetRefreshWorker>()
                        .setInputData(
                            workDataOf(
                                WidgetRefreshWorker.KEY_KIND to kind.name,
                                WidgetRefreshWorker.KEY_APP_WIDGET_IDS to intArrayOf(appWidgetId),
                            ),
                        )
                        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                        .build()

                    try {
                        workManager.enqueueUniqueWork(
                            uniqueWorkNameForWidget(kind, appWidgetId),
                            ExistingWorkPolicy.REPLACE,
                            request,
                        ).await()
                        true
                    } catch (err: CancellationException) {
                        throw err
                    } catch (err: Throwable) {
                        Log.w(TAG, "Failed to enqueue widget refresh for kind=$kind id=$appWidgetId", err)
                        false
                    }
                }
            }.awaitAll().all { it }
        }
    }

    suspend fun enqueueAll(context: Context): Boolean {
        testEnqueueObserver?.invoke(null, emptyList())
        val override = testEnqueueOverride
        if (override != null) {
            return override(null, emptyList())
        }

        val request = OneTimeWorkRequestBuilder<WidgetRefreshWorker>()
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
            .build()

        return try {
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                uniqueWorkNameForAll(),
                ExistingWorkPolicy.REPLACE,
                request,
            ).await()
            true
        } catch (err: CancellationException) {
            throw err
        } catch (err: Throwable) {
            Log.w(TAG, "Failed to enqueue full widget refresh", err)
            false
        }
    }

    fun cancelForWidgetId(context: Context, appWidgetId: Int) {
        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) return
        val appContext = context.applicationContext
        for (kind in WidgetKind.entries) {
            runCatching {
                WorkManager.getInstance(appContext).cancelUniqueWork(
                    uniqueWorkNameForWidget(kind, appWidgetId),
                )
            }
        }
    }
}
