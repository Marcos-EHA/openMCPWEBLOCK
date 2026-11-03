import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaunchOperations, UnknownLaunchOutcomeError } from './LaunchOperations.js'
import { WebUIServer } from './WebUIServer.js'

const directories: string[] = []
const servers: WebUIServer[] = []
const request = { platformId: 'chatgpt', purpose: 'user' as const, count: 1 }
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
function directory() {
  const path = mkdtempSync(join(tmpdir(), 'workspace-launch-test-'))
  directories.push(path)
  return path
}
afterEach(() => {
  for (const server of servers.splice(0)) server.stop()
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('recoverable launch operations', () => {
  test('repeated request identity dispatches only once and retains completion', async () => {
    const operations = new LaunchOperations(directory())
    let calls = 0
    let finish!: () => void
    const run = async () => { calls++; await new Promise<void>(resolve => { finish = resolve }) }
    const id = 'test-launch-request-0001'
    expect(operations.start(id, request, run).status).toBe('running')
    operations.start(id, { count: 1, purpose: 'user', platformId: 'chatgpt' }, run)
    await tick()
    expect(calls).toBe(1)
    finish()
    await tick()
    expect(operations.get(id)?.status).toBe('succeeded')
    operations.start(id, request, run)
    await tick()
    expect(calls).toBe(1)
  })

  test('completed history survives restart without exposing request contents', async () => {
    const path = directory()
    const operations = new LaunchOperations(path)
    operations.start('test-launch-request-0002', request, async () => {})
    await tick()
    const restored = new LaunchOperations(path)
    expect(restored.get('test-launch-request-0002')?.status).toBe('succeeded')
    expect(restored.get('test-launch-request-0002')).toMatchObject({
      target: 'relay',
      platformId: 'chatgpt',
    })
    expect(restored.list()[0]).not.toHaveProperty('request')
  })

  test('restart converts unfinished work to unknown and blocks only the same launch scope', async () => {
    const path = directory()
    const operations = new LaunchOperations(path)
    const masterRequest = {
      platformId: 'master', target: 'master' as const, purpose: 'user' as const, count: 1,
    }
    let finish!: () => void
    operations.start('test-launch-request-0003', masterRequest, async () => {
      await new Promise<void>(resolve => { finish = resolve })
    })
    await tick()
    const restored = new LaunchOperations(path)
    expect(restored.get('test-launch-request-0003')?.status).toBe('unknown')
    let calls = 0
    restored.start('test-launch-request-local-0001', {
      platformId: 'antigravity', target: 'local', purpose: 'user', count: 1,
    }, async () => { calls++ })
    await tick()
    expect(calls).toBe(1)
    expect(() => restored.start('test-launch-request-0004', masterRequest, async () => { calls++ }))
      .toThrow('unconfirmed outcome')
    expect(calls).toBe(1)
    finish()
    await tick()
  })

  test('unconfirmed Master launches block only the account sessions they may have opened', async () => {
    const path = directory()
    const operations = new LaunchOperations(path)
    let finish!: () => void
    const uncertainMasterRequest = {
      platformId: 'master',
      target: 'master' as const,
      purpose: 'user' as const,
      count: 2,
      masterSessionSourceIds: ['account-a', 'account-b'],
    }
    operations.start('test-master-launch-unknown-01', uncertainMasterRequest, async () => {
      await new Promise<void>(resolve => { finish = resolve })
    })
    await tick()

    const restored = new LaunchOperations(path)
    expect(restored.get('test-master-launch-unknown-01')).toMatchObject({
      status: 'unknown',
      masterSessionSourceIds: ['account-a', 'account-b'],
    })
    let calls = 0
    restored.start('test-master-launch-distinct-01', {
      platformId: 'master',
      target: 'master',
      purpose: 'user',
      count: 1,
      masterSessionSourceIds: ['account-c'],
    }, async () => { calls++ })
    await tick()
    expect(calls).toBe(1)
    expect(() => restored.start('test-master-launch-overlap-01', {
      platformId: 'master',
      target: 'master',
      purpose: 'user',
      count: 1,
      masterSessionSourceIds: ['account-b'],
    }, async () => { calls++ })).toThrow('unconfirmed outcome')
    expect(calls).toBe(1)
    finish()
    await tick()
  })

  test('rejects reused identities with different settings and overlapping new launches', async () => {
    const operations = new LaunchOperations()
    let finish!: () => void
    operations.start('test-launch-request-0005', request, async () => {
      await new Promise<void>(resolve => { finish = resolve })
    })
    await tick()
    expect(() => operations.start('test-launch-request-0005', { ...request, count: 2 }, async () => {}))
      .toThrow('different settings')
    expect(() => operations.start('test-launch-request-0006', request, async () => {}))
      .toThrow('running')
    finish()
    await tick()
  })

  test('does not dispatch when the initial durable save fails', async () => {
    const path = directory()
    const operations = new LaunchOperations(path)
    rmSync(path, { recursive: true })
    writeFileSync(path, 'not a directory')
    let calls = 0
    expect(() => operations.start('test-launch-request-0007', request, async () => { calls++ })).toThrow()
    await tick()
    expect(calls).toBe(0)
    expect(operations.list()).toHaveLength(0)
  })

  test('retains handler failures without automatically retrying', async () => {
    const path = directory()
    const operations = new LaunchOperations(path)
    operations.start('test-launch-request-0008', request, async () => { throw new Error('preparation failed') })
    await tick()
    expect(new LaunchOperations(path).get('test-launch-request-0008')).toMatchObject({
      status: 'failed', error: 'preparation failed',
    })
  })

  test('persists an unconfirmed launch as unknown and blocks same-scope retries', async () => {
    const path = directory()
    const operations = new LaunchOperations(path)
    operations.start('test-launch-unknown-0001', request, async () => {
      throw new UnknownLaunchOutcomeError('Inspect the existing Relay before retrying.')
    })
    await tick()
    const restored = new LaunchOperations(path)
    expect(restored.get('test-launch-unknown-0001')).toMatchObject({
      status: 'unknown',
      error: 'Inspect the existing Relay before retrying.',
    })
    expect(() => restored.start('test-launch-unknown-0002', request, async () => {}))
      .toThrow('unconfirmed outcome')
    expect(restored.reconcileUnknown('test-launch-unknown-0001')).toMatchObject({
      status: 'reconciled',
    })
    restored.start('test-launch-unknown-0003', request, async () => {})
    await tick()
    expect(restored.get('test-launch-unknown-0003')?.status).toBe('succeeded')
  })

  test('migrates older handshake timeouts out of the misleading failed status', () => {
    const path = directory()
    const id = 'test-legacy-handshake-01'
    writeFileSync(join(path, id + '.json'), JSON.stringify({
      id,
      status: 'failed',
      createdAt: Date.now(),
      finishedAt: Date.now(),
      target: 'relay',
      platformId: 'chatgpt',
      error: 'Error: SA setup failed. Details: WebPromptDeliveryUnconfirmedError: Timeout waiting for response. Delivery is unconfirmed.',
      request: { platformId: 'chatgpt', purpose: 'agent', count: 1 },
    }))

    const restored = new LaunchOperations(path)
    expect(restored.get(id)).toMatchObject({
      status: 'unknown',
      purpose: 'agent',
      error: expect.stringContaining('ACK de inicio no confirmado'),
    })
    expect(restored.get(id)?.error).not.toContain('SA setup failed')
    expect(JSON.parse(readFileSync(join(path, id + '.json'), 'utf8')).status).toBe('unknown')
    expect(() => restored.start('test-legacy-handshake-02', request, async () => {}))
      .toThrow('unconfirmed outcome')
  })

  test('HTTP acknowledges before completion and exposes protected recoverable status', async () => {
    const server = new WebUIServer(0, '127.0.0.1', directory())
    servers.push(server)
    let calls = 0
    let finish!: () => void
    server.setHandlers({ onLaunch: async () => {
      calls++
      await new Promise<void>(resolve => { finish = resolve })
    } })
    await server.start()
    const url = 'http://127.0.0.1:' + server.getListeningPort()
    const headers = { Origin: url, 'Content-Type': 'application/json' }
    const id = 'test-http-launch-request-01'
    const send = () => fetch(url + '/api/launch?async=1', {
      method: 'POST', headers, body: JSON.stringify({ ...request, requestId: id }),
      signal: AbortSignal.timeout(3000),
    })
    try {
      const accepted = await send()
      expect(accepted.status).toBe(202)
      expect((await accepted.json()).operation).toMatchObject({ id, status: 'running' })
      expect((await send()).status).toBe(202)
      expect(calls).toBe(1)
      const state = await fetch(url + '/api/launch-operations?id=' + id, { headers })
      expect((await state.json()).operation.status).toBe('running')
      const forbidden = await fetch(url + '/api/launch-operations', { headers: { Origin: 'http://other.invalid' } })
      expect(forbidden.status).toBe(403)
      const missing = await fetch(url + '/api/launch-operations?id=missing', { headers })
      expect(missing.status).toBe(404)
    } finally {
      finish?.()
      await tick()
    }
    const completed = await fetch(url + '/api/launch-operations?id=' + id, { headers })
    expect((await completed.json()).operation.status).toBe('succeeded')
  })

  test('HTTP reconciliation requires same-origin confirmation and releases the launch scope', async () => {
    const server = new WebUIServer(0, '127.0.0.1', directory())
    servers.push(server)
    server.setHandlers({ onLaunch: async () => {
      throw new UnknownLaunchOutcomeError('Inspect the Relay.')
    } })
    await server.start()
    const url = 'http://127.0.0.1:' + server.getListeningPort()
    const headers = { Origin: url, 'Content-Type': 'application/json' }
    const requestId = 'test-http-unknown-001'
    const accepted = await fetch(url + '/api/launch?async=1', {
      method: 'POST', headers,
      body: JSON.stringify({ ...request, requestId }),
      signal: AbortSignal.timeout(3000),
    })
    expect(accepted.status).toBe(202)
    await tick()

    const crossOrigin = await fetch(url + '/api/launch-operations/reconcile', {
      method: 'POST',
      headers: { ...headers, Origin: 'http://other.invalid' },
      body: JSON.stringify({ operationId: requestId, inspected: true }),
    })
    expect(crossOrigin.status).toBe(403)
    const unconfirmed = await fetch(url + '/api/launch-operations/reconcile', {
      method: 'POST', headers,
      body: JSON.stringify({ operationId: requestId, inspected: false }),
    })
    expect(unconfirmed.status).toBe(400)
    const reconciled = await fetch(url + '/api/launch-operations/reconcile', {
      method: 'POST', headers,
      body: JSON.stringify({ operationId: requestId, inspected: true }),
    })
    expect(reconciled.status).toBe(200)
    expect((await reconciled.json()).operation.status).toBe('reconciled')
  })
})
