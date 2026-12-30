package `fun`.yunle.todo.data.sync

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import `fun`.yunle.todo.TodoApplication
import `fun`.yunle.todo.auth.AuthStatus
import `fun`.yunle.todo.auth.ReauthRequiredException
import `fun`.yunle.todo.auth.SessionSwitchedException
import java.io.IOException
import java.util.concurrent.TimeUnit

class TodoSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val app = applicationContext as? TodoApplication ?: return Result.success()
        if (app.authManager.snapshot.value.status != AuthStatus.AUTHENTICATED) {
            return Result.success()
        }

        val syncResult = app.repository.syncNow()
        if (syncResult.isSuccess) {
            return Result.success()
        }

        val error = syncResult.exceptionOrNull()
        val hasPending = app.repository.snapshot.value.hasPendingSync
        if (!hasPending) {
            return Result.success()
        }

        return when (error) {
            is ReauthRequiredException, is SessionSwitchedException -> Result.success()
            is TodoApiException -> {
                if (error.status == 429 || error.status == 503 || error.status >= 500) {
                    Result.retry()
                } else {
                    Result.success()
                }
            }
            is IOException -> Result.retry()
            else -> Result.retry()
        }
    }
}

object TodoSyncScheduler {
    private const val UNIQUE_WORK_NAME = "yunle_todo_cloud_sync"

    fun enqueue(context: Context, replaceExisting: Boolean = false, delaySeconds: Long = 0) {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()

        val request = OneTimeWorkRequestBuilder<TodoSyncWorker>()
            .setConstraints(constraints)
            .setInitialDelay(delaySeconds, TimeUnit.SECONDS)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
            .build()

        runCatching {
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_WORK_NAME,
                if (replaceExisting) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP,
                request,
            )
        }
    }

    fun cancel(context: Context) {
        runCatching {
            WorkManager.getInstance(context.applicationContext).cancelUniqueWork(UNIQUE_WORK_NAME)
        }
    }
}
