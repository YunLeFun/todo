import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { completionSoundEnabled, playCompletionSound } from '@/features/completion-sound'
import { createMemoryStorage } from '@/features/sync'
import { GUEST_PARTITION, useTodoStore } from '../store'

beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  completionSoundEnabled.value = true
  vi.restoreAllMocks()
})

async function setup() {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  const store = useTodoStore()
  const storage = createMemoryStorage()
  store.configureDeps({
    storage,
    getAuthSnapshot: () => ({ status: 'guest', uid: null }),
  })
  await store.switchPartition(null)
  await store.createTask({ title: '写周报' })
  return {
    play,
    store,
    storage,
    id: store.tasks[0]!.id,
  }
}

it('chimes once after a committed completion, never for repeats, undo, reopen or disabled sound', async () => {
  const { play, store, id } = await setup()
  expect(completionSoundEnabled.value).toBe(true)
  const [result] = await Promise.all([
    store.completeTask(id),
    store.completeTask(id),
  ])
  expect(play).toHaveBeenCalledTimes(1)
  await store.undoCompleteTask(id, result!.seq, result!.previousStatus)
  expect(play).toHaveBeenCalledTimes(1)
  await store.updateTask(id, { status: 'completed' })
  await store.toggleTaskComplete(id)
  expect(play).toHaveBeenCalledTimes(2)
  completionSoundEnabled.value = false
  await store.toggleTaskComplete(id)
  expect(play).toHaveBeenCalledTimes(2)
})

it('stays silent on storage errors, background refresh and partition changes', async () => {
  const { play, store, id, storage } = await setup()
  vi.spyOn(storage, 'enqueueMutationBatch').mockRejectedValueOnce(new Error('write failed'))
  await expect(store.completeTask(id)).rejects.toThrow('write failed')
  const record = (await storage.getRecord!(GUEST_PARTITION, id))!
  await storage.putRecords(GUEST_PARTITION, [
    {
      ...record,
      value: { ...record.value!, status: 'completed' },
    },
  ])
  await store.refreshFromStorage()
  expect(store.tasks[0]!.value.status).toBe('completed')
  await store.toggleTaskComplete(id)
  await Promise.all([
    store.completeTask(id),
    store.switchPartition('other'),
  ])
  await store.switchPartition(null)
  expect(play).not.toHaveBeenCalled()
})

it('coalesces rapid clicks and plays once for a batch only if it changed tasks', async () => {
  const { play, store, id } = await setup()
  await Promise.all([
    store.toggleTaskComplete(id),
    store.toggleTaskComplete(id),
  ])
  expect(store.tasks[0]!.value.status).toBe('completed')
  expect(play).toHaveBeenCalledTimes(1)
  await store.createTask({ title: '第二项' })
  const ids = store.tasks.map(task => task.id)
  await store.batchSetTasksCompleted(ids, false)
  await store.batchSetTasksCompleted(ids, true)
  await store.batchSetTasksCompleted(ids, true)
  expect(play).toHaveBeenCalledTimes(2)
})

it('isolates playback failures from the write', () => {
  const player = new Audio()
  vi.spyOn(player, 'play').mockRejectedValue(new Error('blocked'))
  expect(() => playCompletionSound(player)).not.toThrow()
})
