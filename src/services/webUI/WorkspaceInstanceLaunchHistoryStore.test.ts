import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFile, writeFile } from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceInstanceLaunchHistoryStore } from './WorkspaceInstanceLaunchHistoryStore.js'

describe('WorkspaceInstanceLaunchHistoryStore', () => {
  let directory = ''

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-instance-launch-history-'))
  })

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  test('persists dated events across restarts and isolates instances', async () => {
    const filePath = join(directory, 'events.jsonl')
    const store = new WorkspaceInstanceLaunchHistoryStore(filePath)
    await store.append({
      instanceId: 'relay-one',
      status: 'starting',
      detail: 'Launch requested',
      timestamp: 100,
    })
    await store.append({
      instanceId: 'relay-one',
      status: 'failed',
      detail: 'Extension did not become ready',
      timestamp: 101,
    })
    await store.append({
      instanceId: 'relay-one',
      status: 'unknown',
      detail: 'Startup acknowledgement was not confirmed',
      timestamp: 102,
    })
    await store.append({
      instanceId: 'relay-two',
      status: 'ready',
      detail: 'Started',
      timestamp: 103,
    })

    const restored = new WorkspaceInstanceLaunchHistoryStore(filePath)
    expect(await restored.list('relay-one')).toMatchObject([
      { status: 'unknown', detail: 'Startup acknowledgement was not confirmed', timestamp: 102 },
      { status: 'failed', detail: 'Extension did not become ready', timestamp: 101 },
      { status: 'starting', detail: 'Launch requested', timestamp: 100 },
    ])
    expect(await restored.list('relay-two')).toHaveLength(1)
  })

  test('migrates misleading failed handshake history to unknown', async () => {
    const filePath = join(directory, 'legacy-events.jsonl')
    await writeFile(filePath, JSON.stringify({
      id: 'legacy-event-1',
      instanceId: 'relay-legacy',
      status: 'failed',
      detail: 'Falló la preparación · WebPromptDeliveryUnconfirmedError: Timeout waiting for response. Delivery is unconfirmed.',
      timestamp: 101,
    }) + '\n')
    const restored = new WorkspaceInstanceLaunchHistoryStore(filePath)

    expect(await restored.list('relay-legacy')).toMatchObject([{
      status: 'unknown',
      detail: expect.stringContaining('ACK de inicio no confirmado'),
    }])
    expect(JSON.parse((await readFile(filePath, 'utf8')).trim()).status).toBe('unknown')
  })

  test('rejects invalid instance identifiers, limits and oversized details', async () => {
    const store = new WorkspaceInstanceLaunchHistoryStore(join(directory, 'events.jsonl'))
    await expect(store.list('')).rejects.toThrow('instanceId')
    await expect(store.list('relay-one', 101)).rejects.toThrow('limit')
    await expect(store.append({
      instanceId: 'relay-one',
      status: 'failed',
      detail: 'x'.repeat(4_001),
    })).rejects.toThrow('cannot exceed')
  })
})
