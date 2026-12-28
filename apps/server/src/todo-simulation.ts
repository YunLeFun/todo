import type { CosAttachmentClient } from './attachments/cos-client.js'
import type { SimulationCommand, SimulationStatus } from './simulation-control.js'
import { extensionForAttachmentContentType } from './attachments/types.js'
import { sha256Hex } from './crypto.js'

export interface SimulationAttachment {
  id: string
  task: string
  contentType: string
  key: string
  staging: string | null
}

export interface SimulationStore {
  controlSimulation: (uid: string, objects?: SimulationAttachment[]) => Promise<SimulationStatus & { objects?: SimulationAttachment[] }>
}

export function todoSimulation(store: SimulationStore, cos?: Pick<CosAttachmentClient, 'deleteObject' | 'headObject'>) {
  return async ({ uid, action }: SimulationCommand): Promise<SimulationStatus> => {
    if ((action !== 'inspect' && action !== 'purge') || !/^(?:ylf_)?test_[a-f0-9]{32}$/.test(uid))
      throw new Error('Invalid simulation action')
    const plan = await store.controlSimulation(uid)
    if (plan.state !== 'ready' || !Array.isArray(plan.objects))
      return { state: 'blocked', reason: plan.reason ?? 'storage_unavailable' }
    const hash = await sha256Hex(uid)
    const keys: string[] = []
    for (const item of plan.objects) {
      const ext = extensionForAttachmentContentType(item.contentType)
      const suffix = `${hash}/${item.task}/${item.id}.${ext}`
      if (!ext || !/^att_[\w-]{22}$/.test(item.id) || !/^[a-f\d-]{36}$/.test(item.task)
        || item.key !== `todo/${suffix}` || (item.staging !== null && item.staging !== `staging/${suffix}`)) {
        return { state: 'blocked', reason: 'unknown_attachment' }
      }
      keys.push(item.key, `staging/${suffix}`)
    }
    if (keys.length && !cos)
      return { state: 'blocked', reason: 'storage_unavailable' }
    if (action === 'inspect') {
      if (cos && keys[0])
        await cos.headObject(keys[0])
      return { state: 'ready', records: plan.records }
    }
    // Keep the database manifest until every object has gone. A retry
    // can safely repeat a partial COS delete (missing keys are a success).
    if (cos) {
      for (const key of keys) {
        await cos.deleteObject(key)
        if ((await cos.headObject(key)).exists)
          return { state: 'blocked', reason: 'storage_unavailable' }
      }
    }
    const { state, records, reason } = await store.controlSimulation(uid, plan.objects)
    return { state, records, reason }
  }
}
