import { afterEach, describe, expect, test } from 'bun:test'
import { WebUIServer } from './WebUIServer.js'

// Pruebas de la ruta POST /api/launch-preflight (solo lectura).
// Archivo aparte: no modifica WebUIServer.test.ts.

describe('WebUIServer launch preflight API', () => {
  const servers: WebUIServer[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop()
  })

  async function startWith(handler?: (request: any) => Promise<unknown>) {
    const server = new WebUIServer(0, '127.0.0.1')
    servers.push(server)
    if (handler) server.setHandlers({ onLaunchPreflight: handler })
    await server.start()
    const url = `http://127.0.0.1:${server.getListeningPort()}`
    const post = (body: unknown, origin: string | null = url) => fetch(`${url}/api/launch-preflight`, {
      method: 'POST',
      headers: { ...(origin ? { Origin: origin } : {}), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { url, post }
  }

  const report = {
    generatedAt: '2026-12-10T10:00:00.000Z',
    durationMs: 5,
    target: 'relay',
    verdict: 'ready',
    summary: 'Todo en orden',
    counts: { ok: 1, warning: 0, error: 0 },
    sources: [],
    checks: [{ id: 'general.memory', subject: 'general', level: 'ok', title: 'Memoria', detail: 'ok' }],
  }

  test('rejects cross-origin and missing-Origin requests without running the preflight', async () => {
    const calls: any[] = []
    const { post } = await startWith(async request => { calls.push(request); return report })
    expect((await post({ target: 'relay' }, 'http://attacker.example')).status).toBe(403)
    expect((await post({ target: 'relay' }, null)).status).toBe(403)
    expect(calls).toEqual([])
  })

  test('answers 503 when no preflight handler is configured', async () => {
    const { post } = await startWith()
    expect((await post({ target: 'relay' })).status).toBe(503)
  })

  test('returns the report with no-store caching and passes the validated request to the handler', async () => {
    const calls: any[] = []
    const { post } = await startWith(async request => { calls.push(request); return report })
    const response = await post({
      target: 'master',
      masterSessionSourceIds: ['astra-gpt', 'useai-master'],
      prepareSuperAssistant: true,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual(report)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      target: 'master',
      masterSessionSourceIds: ['astra-gpt', 'useai-master'],
      prepareSuperAssistant: true,
    })
  })

  test('defaults the target to relay and accepts platform and instance count', async () => {
    const calls: any[] = []
    const { post } = await startWith(async request => { calls.push(request); return report })
    expect((await post({})).status).toBe(200)
    expect((await post({ target: 'relay', platformId: 'chatgpt', instanceCount: 3 })).status).toBe(200)
    expect(calls[0]).toMatchObject({ target: 'relay' })
    expect(calls[1]).toMatchObject({ target: 'relay', platformId: 'chatgpt', instanceCount: 3 })
  })

  test('rejects invalid bodies with 400 and never runs the preflight', async () => {
    const calls: any[] = []
    const { post } = await startWith(async request => { calls.push(request); return report })
    const invalid: unknown[] = [
      { target: 'nonsense' },
      { target: 'master', masterSessionSourceIds: 'astra-gpt' },
      { target: 'master', masterSessionSourceIds: [1, 2] },
      { target: 'master', prepareSuperAssistant: 'yes' },
      { target: 'relay', platformId: 42 },
      { target: 'relay', instanceCount: 0 },
      { target: 'relay', instanceCount: 101 },
      { target: 'relay', instanceCount: 1.5 },
      { target: 'relay', instanceCount: '3' },
    ]
    for (const body of invalid) {
      const response = await post(body)
      expect({ body, status: response.status }).toEqual({ body, status: 400 })
    }
    expect(calls).toEqual([])
  })

  test('answers 500 when the preflight handler throws', async () => {
    const { post } = await startWith(async () => { throw new Error('boom') })
    expect((await post({ target: 'relay' })).status).toBe(500)
  })
})
