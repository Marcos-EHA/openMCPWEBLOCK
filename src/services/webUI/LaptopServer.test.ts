import { afterEach, describe, expect, test } from 'bun:test'
import type { IncomingMessage } from 'node:http'
import { LaptopGateway } from '../collaboration/LaptopGateway.js'
import { LaptopPairingStore } from '../collaboration/LaptopPairingStore.js'
import { WorkspaceParticipants } from '../collaboration/WorkspaceParticipants.js'
import {
  assertSafeBindHost,
  isClientAllowed,
  LaptopServer,
  parseAllowRules,
  resolveLaptopServerConfig,
} from './LaptopServer.js'

// Todas las pruebas con sockets usan 127.0.0.1 y un puerto aleatorio: no abren nada en la red local.
// Las direcciones privadas y las listas de clientes se prueban como funciones puras.
const servers: LaptopServer[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.stop()
})

const OP = (n: number) => `op-http-${String(n).padStart(8, '0')}`

function build(options: { resolveClientAddress?: (req: IncomingMessage) => string | undefined } = {}) {
  const now = () => 1_000_000
  const store = new LaptopPairingStore(undefined, now)
  const participants = new WorkspaceParticipants(now)
  const gateway = new LaptopGateway(store, participants)
  const server = new LaptopServer(gateway, store, { host: '127.0.0.1', port: 0, ...options })
  servers.push(server)
  return { store, participants, gateway, server }
}
type Env = ReturnType<typeof build>

async function post(
  server: LaptopServer,
  path: string,
  body: unknown,
  token?: string,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`http://127.0.0.1:${server.getListeningPort()}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await response.text()
  let json: any
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: response.status, headers: response.headers, json }
}

async function pair(env: Env, displayName = 'Laptop de Ana') {
  const { code } = env.store.createPairingCode()
  const result = await post(env.server, '/api/laptop/pair', { code, displayName })
  expect(result.status).toBe(200)
  return { machineId: result.json.machineId as string, token: result.json.token as string }
}

async function join(env: Env, token: string, instanceName = 'inst') {
  const result = await post(env.server, '/api/laptop/join', { instanceName }, token)
  expect(result.status).toBe(200)
  return result.json.id as string
}

describe('LaptopServer configuración y direcciones', () => {
  test('está desactivado salvo que se defina OPENMCP_LAPTOP_HOST', () => {
    expect(resolveLaptopServerConfig({})).toEqual({ enabled: false })
    expect(resolveLaptopServerConfig({ OPENMCP_LAPTOP_HOST: '   ' })).toEqual({ enabled: false })
    expect(resolveLaptopServerConfig({ OPENMCP_LAPTOP_ALLOW: '192.168.1.50' })).toEqual({ enabled: false })
  })

  test('acepta loopback sin lista y exige una lista de clientes fuera de loopback', () => {
    expect(resolveLaptopServerConfig({ OPENMCP_LAPTOP_HOST: '127.0.0.1' })).toEqual({
      enabled: true, host: '127.0.0.1', port: 3017, allowedClients: [],
    })
    expect(() => resolveLaptopServerConfig({ OPENMCP_LAPTOP_HOST: '192.168.1.10' })).toThrow('OPENMCP_LAPTOP_ALLOW')
    expect(resolveLaptopServerConfig({
      OPENMCP_LAPTOP_HOST: '192.168.1.10',
      OPENMCP_LAPTOP_PORT: '4000',
      OPENMCP_LAPTOP_ALLOW: '192.168.1.50, 192.168.1.60/32',
    })).toEqual({
      enabled: true, host: '192.168.1.10', port: 4000, allowedClients: ['192.168.1.50', '192.168.1.60/32'],
    })
  })

  test('rechaza puertos y listas mal formados en lugar de ampliar el acceso', () => {
    for (const port of ['0', '70000', 'abc', '-1', '80.5']) {
      expect(() => resolveLaptopServerConfig({
        OPENMCP_LAPTOP_HOST: '127.0.0.1', OPENMCP_LAPTOP_PORT: port,
      })).toThrow('OPENMCP_LAPTOP_PORT')
    }
    for (const allow of ['0.0.0.0/0', '10.0.0.0/8', '192.168.1.0/33', 'toda-la-red', '192.168.1.0/x', '999.1.1.1']) {
      expect(() => resolveLaptopServerConfig({
        OPENMCP_LAPTOP_HOST: '192.168.1.10', OPENMCP_LAPTOP_ALLOW: allow,
      })).toThrow('Invalid allowed client')
    }
  })

  test('rechaza direcciones comodín, públicas, IPv6 de red local y nombres de host', () => {
    for (const host of ['0.0.0.0', '::', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.1.1', 'fe80::1', 'localhost', '']) {
      expect(() => assertSafeBindHost(host)).toThrow()
    }
    for (const host of ['127.0.0.1', '::1', '10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.1.10', '100.64.0.1', '169.254.1.1']) {
      expect(() => assertSafeBindHost(host)).not.toThrow()
    }
  })

  test('la lista de clientes se evalúa contra la dirección real y falla cerrada', () => {
    const rules = parseAllowRules(['192.168.1.0/24', '10.1.2.3'])
    const bind = '192.168.1.10'
    expect(isClientAllowed('192.168.1.77', bind, rules)).toBe(true)
    expect(isClientAllowed('::ffff:192.168.1.77', bind, rules)).toBe(true)
    expect(isClientAllowed('10.1.2.3', bind, rules)).toBe(true)
    expect(isClientAllowed('10.1.2.4', bind, rules)).toBe(false)
    expect(isClientAllowed('192.168.2.77', bind, rules)).toBe(false)
    expect(isClientAllowed('fe80::1', bind, rules)).toBe(false)
    expect(isClientAllowed('no-es-una-ip', bind, rules)).toBe(false)
    expect(isClientAllowed(undefined, bind, rules)).toBe(false)
    expect(isClientAllowed('192.168.1.77', bind, [])).toBe(false)
  })

  test('en loopback solo se aceptan clientes de loopback aunque la lista incluya otras direcciones', () => {
    const rules = parseAllowRules(['192.168.1.0/24'])
    expect(isClientAllowed('127.0.0.1', '127.0.0.1', [])).toBe(true)
    expect(isClientAllowed('::1', '::1', [])).toBe(true)
    expect(isClientAllowed('::ffff:127.0.0.1', '127.0.0.1', [])).toBe(true)
    expect(isClientAllowed('192.168.1.77', '127.0.0.1', rules)).toBe(false)
  })
})

describe('LaptopServer construcción y ciclo de vida', () => {
  test('no se puede construir con comodín, dirección pública ni sin lista fuera de loopback', () => {
    const store = new LaptopPairingStore()
    const gateway = new LaptopGateway(store, new WorkspaceParticipants())
    expect(() => new LaptopServer(gateway, store, { host: '0.0.0.0', port: 3017 })).toThrow('wildcard')
    expect(() => new LaptopServer(gateway, store, { host: '8.8.8.8', port: 3017, allowedClients: ['192.168.1.5'] })).toThrow('private')
    expect(() => new LaptopServer(gateway, store, { host: '192.168.1.10', port: 3017 })).toThrow('allowed-clients')
    expect(() => new LaptopServer(gateway, store, {
      host: '192.168.1.10', port: 3017, allowedClients: ['0.0.0.0/0'],
    })).toThrow('Invalid allowed client')
  })

  test('un listener fuera de loopback no abre ningún puerto hasta que se inicia', () => {
    const store = new LaptopPairingStore()
    const gateway = new LaptopGateway(store, new WorkspaceParticipants())
    const server = new LaptopServer(gateway, store, {
      host: '192.168.1.10', port: 3017, allowedClients: ['192.168.1.0/24'],
    })
    expect(server.status()).toEqual({
      listening: false, host: '192.168.1.10', port: 3017, allowedClients: ['192.168.1.0/24'],
    })
  })

  test('start y stop controlan el puerto y tras detenerlo no se atiende nada', async () => {
    const { server } = build()
    await server.start()
    expect(server.status().listening).toBe(true)
    const port = server.getListeningPort()
    expect(port).toBeGreaterThan(0)
    server.stop()
    expect(server.status().listening).toBe(false)
    let failed = false
    try {
      await fetch(`http://127.0.0.1:${port}/api/laptop/pair`, { method: 'POST' })
    } catch {
      failed = true
    }
    expect(failed).toBe(true)
  })
})

describe('LaptopServer emparejamiento y rutas autenticadas', () => {
  test('empareja con un código de un solo uso, sin CORS y sin caché', async () => {
    const env = build()
    await env.server.start()
    const { code } = env.store.createPairingCode()

    const first = await post(env.server, '/api/laptop/pair', { code, displayName: 'Laptop de Ana' })
    expect(first.status).toBe(200)
    expect(first.json.machineId).toMatch(/^laptop-[0-9a-f]{12}$/)
    expect(first.json.token.length).toBeGreaterThan(20)
    expect(first.headers.get('cache-control')).toBe('no-store')
    expect(first.headers.get('access-control-allow-origin')).toBeNull()

    const reuse = await post(env.server, '/api/laptop/pair', { code, displayName: 'Otra' })
    expect(reuse.status).toBe(401)
    expect(env.store.list()).toHaveLength(1)
  })

  test('valida el emparejamiento y limita los intentos fallidos con 429', async () => {
    const env = build()
    await env.server.start()
    expect((await post(env.server, '/api/laptop/pair', { code: 5, displayName: 'x' })).status).toBe(400)
    expect((await post(env.server, '/api/laptop/pair', { displayName: 'x' })).status).toBe(400)
    const { code } = env.store.createPairingCode()
    expect((await post(env.server, '/api/laptop/pair', { code, displayName: '<b>x</b>' })).status).toBe(400)
    let last = 0
    for (let i = 0; i < 11; i++) {
      last = (await post(env.server, '/api/laptop/pair', { code: 'AAAA-BBBB-CCCC', displayName: 'Laptop' })).status
    }
    expect(last).toBe(429)
  })

  test('las rutas exigen el token en la cabecera Authorization y nunca en la URL', async () => {
    const env = build()
    await env.server.start()
    const { token } = await pair(env)
    const body = { instanceName: 'inst' }

    expect((await post(env.server, '/api/laptop/join', body)).status).toBe(401)
    expect((await post(env.server, '/api/laptop/join', body, 'corto')).status).toBe(401)
    expect((await post(env.server, '/api/laptop/join', body, 'x'.repeat(43))).status).toBe(401)
    expect((await post(env.server, '/api/laptop/join', body, undefined, { Authorization: `Basic ${token}` })).status).toBe(401)
    expect((await post(env.server, `/api/laptop/join?token=${token}`, { ...body, token })).status).toBe(401)
    expect(env.participants.listParticipants()).toHaveLength(0)

    expect((await post(env.server, '/api/laptop/join', body, token)).status).toBe(200)
  })

  test('flujo completo: unirse, reclamar, latido, mensaje y completar con el resultado en el Workspace', async () => {
    const env = build()
    await env.server.start()
    const { machineId, token } = await pair(env)

    const joined = await post(env.server, '/api/laptop/join', { instanceName: 'claude-1', capabilities: ['code'] }, token)
    expect(joined.status).toBe(200)
    expect(joined.json.id).toBe(`${machineId}:claude-1`)
    expect(joined.json.capabilities).toContain('remote-laptop')

    const task = env.participants.assignTask(joined.json.id, 'revisa el módulo')
    const claim = await post(env.server, '/api/laptop/claim', { opId: OP(1), instanceName: 'claude-1' }, token)
    expect(claim.status).toBe(200)
    expect(claim.json.map((item: { id: string }) => item.id)).toEqual([task.id])

    const beat = await post(env.server, '/api/laptop/heartbeat', { instanceName: 'claude-1' }, token)
    expect(beat.json.status).toBe('busy')
    const progress = await post(env.server, '/api/laptop/in-progress', { instanceName: 'claude-1' }, token)
    expect(progress.json.map((item: { id: string }) => item.id)).toEqual([task.id])
    expect((await post(env.server, '/api/laptop/message', { instanceName: 'claude-1', text: 'avance: 50%' }, token)).status).toBe(200)

    const done = await post(env.server, '/api/laptop/complete', {
      opId: OP(2), instanceName: 'claude-1', taskId: task.id, response: 'listo',
    }, token)
    expect(done.status).toBe(200)
    expect(done.json.status).toBe('completed')
    expect(env.participants.listMessages().map(message => message.text)).toEqual(['avance: 50%', 'Task completed: listo'])
    expect(env.gateway.overview()[0]!.connection).toBe('connected')
  })

  test('publicar un mensaje no oculta que la instancia sigue ocupada con una tarea en curso', async () => {
    const env = build()
    await env.server.start()
    const { token } = await pair(env)
    const id = await join(env, token)
    env.participants.assignTask(id, 'trabajo')
    await post(env.server, '/api/laptop/claim', { opId: OP(1), instanceName: 'inst' }, token)
    await post(env.server, '/api/laptop/message', { instanceName: 'inst', text: 'avance' }, token)
    const instance = env.participants.listParticipants().find(item => item.id === id)!
    expect(instance.status).toBe('busy')
    expect(instance.activity).toBe('working on workspace task')
  })

  test('si se pierde la respuesta, reintentar con el mismo opId no duplica el reclamo ni el resultado', async () => {
    const env = build()
    await env.server.start()
    const { token } = await pair(env)
    const id = await join(env, token)
    const task = env.participants.assignTask(id, 'trabajo')

    const claim = { opId: OP(1), instanceName: 'inst' }
    const firstClaim = await post(env.server, '/api/laptop/claim', claim, token)
    env.participants.assignTask(id, 'segundo trabajo')
    const retryClaim = await post(env.server, '/api/laptop/claim', claim, token)
    expect(retryClaim.json).toEqual(firstClaim.json)
    expect(env.participants.listTasks().filter(item => item.status === 'pending')).toHaveLength(1)

    const completion = { opId: OP(2), instanceName: 'inst', taskId: task.id, response: 'hecho' }
    const firstDone = await post(env.server, '/api/laptop/complete', completion, token)
    const retryDone = await post(env.server, '/api/laptop/complete', completion, token)
    expect(retryDone.status).toBe(200)
    expect(retryDone.json).toEqual(firstDone.json)
    expect(env.participants.listMessages().filter(message => message.text.startsWith('Task completed'))).toHaveLength(1)
    expect((await post(env.server, '/api/laptop/complete', { ...completion, response: 'distinto' }, token)).status).toBe(409)
  })

  test('una laptop solo actúa sobre sus propias instancias y no puede completar tareas ajenas', async () => {
    const env = build()
    await env.server.start()
    const a = await pair(env, 'Laptop A')
    const b = await pair(env, 'Laptop B')
    const idA = await join(env, a.token)
    await join(env, b.token)
    const task = env.participants.assignTask(idA, 'trabajo de A')
    await post(env.server, '/api/laptop/claim', { opId: OP(1), instanceName: 'inst' }, a.token)

    const stolen = await post(env.server, '/api/laptop/complete', {
      opId: OP(2), instanceName: 'inst', taskId: task.id, response: 'robado',
    }, b.token)
    expect(stolen.status).toBe(400)
    expect((await post(env.server, '/api/laptop/join', { instanceName: `${a.machineId}:inst` }, b.token)).status).toBe(400)
    expect(env.participants.listTasks()[0]!.status).toBe('claimed')
  })

  test('revocar corta el acceso de inmediato y deja la instancia desconectada', async () => {
    const env = build()
    await env.server.start()
    const { machineId, token } = await pair(env)
    await join(env, token)

    expect(env.gateway.revoke(machineId)).toBe(true)
    expect((await post(env.server, '/api/laptop/heartbeat', { instanceName: 'inst' }, token)).status).toBe(401)
    expect((await post(env.server, '/api/laptop/claim', { opId: OP(1), instanceName: 'inst' }, token)).status).toBe(401)
    expect(env.participants.listParticipants()[0]!.status).toBe('offline')
    expect(env.gateway.overview()[0]!.connection).toBe('revoked')
  })
})

describe('LaptopServer superficie expuesta y validación de entrada', () => {
  test('no sirve la interfaz, el estado ni las rutas de control de la WebUI principal', async () => {
    const env = build()
    await env.server.start()
    const { token } = await pair(env)
    const base = `http://127.0.0.1:${env.server.getListeningPort()}`
    const paths = ['/', '/health', '/api/status', '/api/workspace/assign', '/api/workspace/join',
      '/api/workspace/claim', '/api/workspace/complete', '/api/launch-operations', '/api/laptop/join/', '/api/laptop/unknown']
    for (const path of paths) {
      const viaPost = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: '{}',
      })
      const viaGet = await fetch(base + path, { headers: { Authorization: `Bearer ${token}` } })
      expect([path, viaPost.status]).toEqual([path, 404])
      expect([path, viaGet.status]).toEqual([path, 404])
    }
  })

  test('solo admite POST con JSON y no responde a OPTIONS ni envía cabeceras CORS', async () => {
    const env = build()
    await env.server.start()
    const base = `http://127.0.0.1:${env.server.getListeningPort()}`
    const get = await fetch(`${base}/api/laptop/join`)
    expect(get.status).toBe(405)
    expect(get.headers.get('allow')).toBe('POST')
    const options = await fetch(`${base}/api/laptop/join`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://pagina-externa.example', 'Access-Control-Request-Method': 'POST' },
    })
    expect(options.status).toBe(405)
    expect(options.headers.get('access-control-allow-origin')).toBeNull()
    const plain = await fetch(`${base}/api/laptop/join`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}',
    })
    expect(plain.status).toBe(415)
  })

  test('valida el cuerpo: JSON inválido, no objeto y tamaño excesivo', async () => {
    const env = build()
    await env.server.start()
    const { token } = await pair(env)
    for (const body of ['no es json', '[]', '42', 'null', '']) {
      const result = await post(env.server, '/api/laptop/heartbeat', body, token)
      expect([body, result.status]).toEqual([body, 400])
    }
    const huge = await post(env.server, '/api/laptop/message', { instanceName: 'inst', text: 'x'.repeat(70_000) }, token)
    expect(huge.status).toBe(413)
  })

  test('rechaza clientes cuya dirección real no está permitida y no confía en cabeceras de reenvío', async () => {
    let remote = '192.168.1.77'
    const env = build({ resolveClientAddress: () => remote })
    await env.server.start()
    const { code } = env.store.createPairingCode()
    const spoofing = { 'X-Forwarded-For': '127.0.0.1', 'X-Real-IP': '127.0.0.1', Forwarded: 'for=127.0.0.1' }

    const denied = await post(env.server, '/api/laptop/pair', { code, displayName: 'Intruso' }, undefined, spoofing)
    expect(denied.status).toBe(403)
    expect((await post(env.server, '/api/laptop/join', { instanceName: 'inst' }, 'x'.repeat(43), spoofing)).status).toBe(403)
    expect(env.store.list()).toHaveLength(0)

    // El código no se gastó: desde una dirección permitida sigue siendo válido.
    remote = '127.0.0.1'
    expect((await post(env.server, '/api/laptop/pair', { code, displayName: 'Laptop de Ana' })).status).toBe(200)
  })

  test('un error interno devuelve un mensaje genérico sin detalles', async () => {
    const store = new LaptopPairingStore()
    const broken = { join: () => { throw new Error('detalle secreto /ruta/privada') } } as unknown as LaptopGateway
    const server = new LaptopServer(broken, store, { host: '127.0.0.1', port: 0 })
    servers.push(server)
    await server.start()
    const original = console.error
    console.error = () => {}
    try {
      const result = await post(server, '/api/laptop/join', { instanceName: 'inst' }, 'x'.repeat(43))
      expect(result.status).toBe(500)
      expect(result.json).toEqual({ error: 'Internal error.' })
    } finally {
      console.error = original
    }
  })
})
