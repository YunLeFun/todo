package `fun`.yunle.todo

import android.content.Context
import android.media.AudioAttributes
import android.media.SoundPool
import java.util.concurrent.Executors

internal class CompletionSound(context: Context, private val play: (() -> Unit)? = null) {
    private val app = context.applicationContext
    private val preferences = app.getSharedPreferences("todo_feedback", Context.MODE_PRIVATE)
    var enabled: Boolean
        get() = preferences.getBoolean("completion_sound", true)
        set(value) = preferences.edit().putBoolean("completion_sound", value).apply()

    fun onCompleted() {
        if (!enabled) return
        if (play != null) {
            try {
                play.invoke()
            } catch (_: RuntimeException) {
                // Audio failures must never affect a committed mutation.
            }
            return
        }
        sharedPlayer(app).play()
    }

    private class AsyncSoundPool(app: Context) {
        private val appContext = app.applicationContext
        private val executor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "todo-completion-sound").apply { isDaemon = true }
        }
        private val lock = Any()
        private var soundPool: SoundPool? = null
        private var soundId: Int = 0
        private var loaded = false
        private var loading = false
        private var pendingPlay = false

        init {
            executor.execute {
                ensureLoaded()
            }
        }

        private fun resetFailedPool(failedPool: SoundPool?) {
            val toRelease = synchronized(lock) {
                if (failedPool == null || soundPool === failedPool) {
                    val current = soundPool
                    soundPool = null
                    soundId = 0
                    loaded = false
                    loading = false
                    pendingPlay = false
                    current ?: failedPool
                } else {
                    failedPool
                }
            }
            try {
                toRelease?.release()
            } catch (_: RuntimeException) {}
        }

        private fun ensureLoaded() {
            val shouldStart = synchronized(lock) {
                if (soundPool != null || loading) {
                    false
                } else {
                    loading = true
                    true
                }
            }
            if (!shouldStart) return

            var createdPool: SoundPool? = null
            try {
                val attributes = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                val pool = SoundPool.Builder()
                    .setMaxStreams(2)
                    .setAudioAttributes(attributes)
                    .build()
                createdPool = pool
                pool.setOnLoadCompleteListener { loadedPool, sampleId, status ->
                    if (status == 0) {
                        val shouldPlay = synchronized(lock) {
                            if (soundPool === loadedPool && sampleId == soundId) {
                                loaded = true
                                loading = false
                                val deferred = pendingPlay
                                pendingPlay = false
                                deferred
                            } else {
                                false
                            }
                        }
                        if (shouldPlay) {
                            try {
                                loadedPool.play(sampleId, 0.65f, 0.65f, 1, 0, 1.0f)
                            } catch (_: RuntimeException) {}
                        }
                    } else {
                        resetFailedPool(loadedPool)
                    }
                }
                val loadFailed = synchronized(lock) {
                    val id = pool.load(appContext, R.raw.completion, 1)
                    if (id == 0) {
                        true
                    } else {
                        soundPool = pool
                        soundId = id
                        false
                    }
                }
                if (loadFailed) {
                    resetFailedPool(pool)
                }
            } catch (_: RuntimeException) {
                resetFailedPool(createdPool)
            }
        }

        fun play() {
            executor.execute {
                val (pool, id, isReady, shouldRetryLoad) = synchronized(lock) {
                    val p = soundPool
                    if (p == null || soundId == 0) {
                        pendingPlay = true
                        PlayAction(null, 0, false, !loading)
                    } else if (!loaded) {
                        pendingPlay = true
                        PlayAction(p, soundId, false, false)
                    } else {
                        PlayAction(p, soundId, true, false)
                    }
                }
                if (shouldRetryLoad) {
                    ensureLoaded()
                    return@execute
                }
                if (isReady && pool != null) {
                    try {
                        pool.play(id, 0.65f, 0.65f, 1, 0, 1.0f)
                    } catch (_: RuntimeException) {}
                }
            }
        }

        private data class PlayAction(
            val pool: SoundPool?,
            val id: Int,
            val isReady: Boolean,
            val shouldRetryLoad: Boolean,
        )
    }

    companion object {
        @Volatile
        private var instance: AsyncSoundPool? = null

        private fun sharedPlayer(app: Context): AsyncSoundPool =
            instance ?: synchronized(this) {
                instance ?: AsyncSoundPool(app).also { instance = it }
            }
    }
}
