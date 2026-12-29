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
        private val executor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "todo-completion-sound").apply { isDaemon = true }
        }
        private val lock = Any()
        private var soundPool: SoundPool? = null
        private var soundId: Int = 0
        private var loaded = false
        private var pendingPlay = false

        init {
            executor.execute {
                ensureLoaded(app)
            }
        }

        private fun ensureLoaded(app: Context) {
            try {
                val attributes = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                val pool = SoundPool.Builder()
                    .setMaxStreams(2)
                    .setAudioAttributes(attributes)
                    .build()
                pool.setOnLoadCompleteListener { loadedPool, sampleId, status ->
                    if (status == 0) {
                        val shouldPlay = synchronized(lock) {
                            if (sampleId == soundId) {
                                loaded = true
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
                        synchronized(lock) {
                            pendingPlay = false
                        }
                    }
                }
                synchronized(lock) {
                    val id = pool.load(app, R.raw.completion, 1)
                    soundPool = pool
                    soundId = id
                }
            } catch (_: RuntimeException) {
                // Headless or audio-less environments should silently skip sound playback.
            }
        }

        fun play() {
            executor.execute {
                val (pool, id, isReady) = synchronized(lock) {
                    val p = soundPool
                    if (p == null || soundId == 0) {
                        pendingPlay = true
                        Triple(null, 0, false)
                    } else if (!loaded) {
                        pendingPlay = true
                        Triple(p, soundId, false)
                    } else {
                        Triple(p, soundId, true)
                    }
                }
                if (isReady && pool != null) {
                    try {
                        pool.play(id, 0.65f, 0.65f, 1, 0, 1.0f)
                    } catch (_: RuntimeException) {}
                }
            }
        }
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
