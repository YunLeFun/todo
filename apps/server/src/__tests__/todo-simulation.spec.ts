import type { SimulationCommand } from '../simulation-control.js'
import type { PgClientLike, PgPoolLike } from '../storage/postgres-store.js'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { expect, it, vi } from 'vitest'
import { sha256Hex } from '../crypto.js'
import { createPostgresTodoStore } from '../storage/postgres-store.js'
import { todoSimulation } from '../todo-simulation.js'

it('preflights collaboration and private attachments, rechecks the manifest and keeps other authors', async () => {
  const pg = new PGlite()
  try {
    const folder = fileURLToPath(new URL('../../migrations/postgres/', import.meta.url).href)
    await pg.exec('create role todo_sync_owner superuser; create role todo_sync_api; set role todo_sync_owner;')
    for (const file of readdirSync(folder).filter(f => f.endsWith('.sql')).sort()) {
      const sql = readFileSync(join(folder, file), 'utf8')
      await pg.exec(sql)
      if (file.endsWith('_simulation_cleanup.sql'))
        await pg.exec(sql)
    }
    const pool: PgPoolLike = {
      async connect(): Promise<PgClientLike> {
        return {
          async query<T>(text: string, args?: unknown[]) {
            const result = await pg.query<T>(text, args)
            if (text.toLowerCase() === 'begin')
              await pg.exec('set local role todo_sync_api')
            return { rows: result.rows }
          },
          release() {},
        }
      },
      async end() {},
    }
    const store = createPostgresTodoStore({ pool })
    const uid = `ylf_test_${'a'.repeat(32)}`
    const peer = 'ordinary'
    const command: SimulationCommand = {
      uid,
      action: 'inspect',
      requestId: randomUUID(),
      operationId: randomUUID(),
      label: 'ylf_test_1',
    }
    const purge: SimulationCommand = { ...command, action: 'purge' }
    const list = randomUUID()
    const cos = {
      deleteObject: vi.fn(async (_key: string) => {}),
      headObject: vi.fn(async (_key: string) => ({ exists: false as const })),
    }
    const control = todoSimulation(store, cos)
    await pg.query('insert into todo_sync.accounts(owner_uid) values ($1),($2)', [uid, peer])
    await pg.query('insert into todo_sync.records(owner_uid,id,kind,version,change_seq,value) values ($1,$2,\'list\',1,1,\'{}\'),($3,$2,\'list\',1,1,\'{}\')', [uid, list, peer])
    await pg.query('insert into todo_sync.shared_lists(id,owner_uid,title) values ($1,$2,\'Test\')', [list, uid])
    await pg.query('insert into todo_sync.shared_list_members(list_id,uid,membership_instance_id,role) values ($1,$2,$3,\'editor\')', [
      list,
      peer,
      randomUUID(),
    ])
    await expect(store.controlSimulation(peer, [])).rejects.toThrow()
    expect((await control(command)).reason).toBe('shared_data')
    expect((await control(purge)).reason).toBe('shared_data')
    await pg.query('delete from todo_sync.shared_list_members where list_id=$1', [list])
    const id = 'att_abcdefghijklmnopqrstuv'
    const suffix = `${await sha256Hex(uid)}/${list}/${id}.png`
    await pg.query(`insert into todo_sync.attachments(owner_uid,id,task_id,mutation_id,status,name,content_type,size_bytes,sha256,object_key,staging_key,reservation_expires_at)
      values ($1,$2,$3,$4,'reserved','script.png','image/png',5,repeat('0',64),'foreign',$5,now()+interval '1 hour')`, [
      uid,
      id,
      list,
      randomUUID(),
      `staging/${suffix}`,
    ])
    expect((await control(purge)).reason).toBe('pending_upload')
    await pg.exec('update todo_sync.attachments set status=\'committed\'')
    expect((await control(command)).reason).toBe('unknown_attachment')
    expect((await control(purge)).reason).toBe('unknown_attachment')
    await pg.query('update todo_sync.attachments set object_key=$1', [`todo/${suffix}`])
    expect((await todoSimulation(store)(command)).reason).toBe('storage_unavailable')
    expect((await store.controlSimulation(uid, [])).reason).toBe('changed_attachments')
    expect(await control(command)).toEqual({ state: 'ready', records: 3 })
    expect(cos.deleteObject).not.toHaveBeenCalled()
    cos.deleteObject.mockRejectedValueOnce(new Error('unavailable'))
    await expect(control(purge)).rejects.toThrow('unavailable')
    expect(await control(command)).toEqual({ state: 'ready', records: 3 })
    expect((await control(purge)).state).toBe('purged')
    expect(cos.deleteObject).toHaveBeenCalledWith(`todo/${suffix}`)
    expect(cos.deleteObject).toHaveBeenCalledWith(`staging/${suffix}`)
    expect((await control(purge)).records).toBe(0)
    expect((await pg.query('select owner_uid from todo_sync.records')).rows).toEqual([
      { owner_uid: peer },
    ])
    expect((await pg.query('select owner_uid from todo_sync.accounts')).rows).toEqual([
      { owner_uid: peer },
    ])
  }
  finally {
    await pg.close()
  }
}, 60000)
