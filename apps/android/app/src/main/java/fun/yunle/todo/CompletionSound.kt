package `fun`.yunle.todo

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer

internal class CompletionSound(context: Context, private val play: (() -> Unit)? = null) {
    private val app = context.applicationContext
    private val preferences = app.getSharedPreferences("todo_feedback", Context.MODE_PRIVATE)
    var enabled: Boolean
        get() = preferences.getBoolean("completion_sound", true)
        set(value) = preferences.edit().putBoolean("completion_sound", value).apply()

    // Keep short-lived players alive until completion, including cold widget actions.
    private val active = mutableSetOf<MediaPlayer>()

    @Synchronized
    fun onCompleted() {
        var player: MediaPlayer? = null
        try {
            if (!enabled) return
            if (play != null) return play.invoke()
            val attributes = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            val chime = MediaPlayer.create(app, R.raw.completion, attributes, AudioManager.AUDIO_SESSION_ID_GENERATE)
                ?: return
            player = chime
            active.add(chime)
            chime.setVolume(0.65f, 0.65f)
            chime.setOnCompletionListener { release(it) }
            chime.setOnErrorListener { failed, _, _ ->
                release(failed)
                true
            }
            chime.start()
        } catch (_: RuntimeException) {
            player?.let { release(it) }
        }
    }

    @Synchronized
    private fun release(player: MediaPlayer) {
        if (active.remove(player)) player.release()
    }
}
