import { useStorage } from '@vueuse/core'
import chimeUrl from '@/assets/completion.wav'

export const completionSoundEnabled = useStorage('ylf-todo-completion-sound', true, undefined, { writeDefaults: false })

function prepareChime() {
  try {
    const audio = new Audio(chimeUrl)
    audio.preload = 'auto'
    audio.volume = 0.65
    return audio
  }
  catch {
    return null
  }
}

const chime = prepareChime()

export function playCompletionSound(player = chime) {
  if (!completionSoundEnabled.value || !player)
    return
  try {
    player.currentTime = 0
    void player.play().catch(() => {})
  }
  catch {
    // Audio availability and autoplay policy must never affect a saved task.
  }
}
