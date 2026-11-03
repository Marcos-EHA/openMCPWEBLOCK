import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaptopGateway, LaptopGatewayError } from './LaptopGateway.js'
import { LaptopPairingError, LaptopPairingStore } from './LaptopPairingStore.js'
import { WorkspaceParticipants } from './WorkspaceParticipants.js'

function setup() {
  let t = 1_000_000
  const now = () => t
  const store = new LaptopPairingStore(undefined, now)
  const participants = new WorkspaceParticipants(now)
  const gateway = new LaptopGateway(store, participants)
  const pair = (name: string) => store.redeem(store.createPairingCode().code, name)
  return { store, participants, gateway, pair, advance: (ms: number) => { t += ms } }
}

function statusOf(run: () => unknown): number | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof LaptopGatewayError ? error.status : -1
  }
  return undefined
}

const OP = (n: number) => `op-test-${String(n).padStart(8, '0')}`

describe('LaptopGateway autenticación y propiedad', () => {
  test('rechaza tokens inválidos con 401', () => {
    const { gateway } = setup()
    expect(statusOf(() => gateway.join('token-inexistente-0123456789', { instanceName: 'a' }))).toBe(401)
    expect(statusOf(() => gateway.join(undefined, { instanceName: 'a' }))).toBe(401)
  })

  test('registra la instancia bajo el prefijo de su laptop', () => {
    const { gateway, pair } = setup()
    const { machine, token } = pair('Laptop de Ana')
    const participant = gateway.join(token, { instanceName: 'claude-1', capabilities: ['code'] })
    expect(participant.id).toBe(`${machine.id}:claude-1`)
    expect(participant.displayName).toBe('Laptop de Ana · claude-1')
    expect(participant.capabilities).toContain('remote-laptop')
    expect(participant.status).toBe('online')
  })

  test('una laptop no puede actuar sobre instancias de otra ni de otro prefijo', () => {
    const { gateway, pair } = setup()
    const a = pair('Laptop A')
    const b = pair('Laptop B')
    gateway.join(a.token, { instanceName: 'inst' })
    // B no se ha unido: su ID propio no existe, no puede tocar el de A.
    expect(statusOf(() => gateway.presence(b.token, { instanceName: 'inst', status: 'busy' }))).toBe(400)
    // Intentar suplantar el prefijo de A con ':' se rechaza por validación.
    expect(statusOf(() => gateway.join(b.token, { instanceName: `${a.machine.id}:inst` }))).toBe(400)
    expect(statusOf(() => gateway.join(b.token, { instanceName: '../x' }))).toBe(400)
  })

  test('valida tipos de entrada', () => {
    const { gateway, pair } = setup()
    const { token } = pair('Laptop')
    expect(statusOf(() => gateway.join(token, { instanceName: 'a', provider: 5 }))).toBe(400)
    expect(statusOf(() => gateway.join(token, { instanceName: 'a', capabilities: [1] }))).toBe(400)
    gateway.join(token, { instanceName: 'a' })
    expect(statusOf(() => gateway.presence(token, { instanceName: 'a', status: 'volando' }))).toBe(400)
    expect(statusOf(() => gateway.postMessage(token, { instanceName: 'a', text: 42 }))).toBe(400)
  })
})

describe('LaptopGateway tareas, mensajes y duplicados', () => {
  test('asigna, reclama y completa una tarea y publica el resultado', () => {
    const { gateway, participants, pair } = setup()
    const { machine, token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const [task] = participants.assignTaskToParticipants([id], 'revisa el módulo')

    const claimed = gateway.claim(token, { opId: OP(1), instanceName: 'inst' })
    expect(claimed.map(item => item.id)).toEqual([task!.id])
    expect(claimed[0]!.status).toBe('claimed')

    const done = gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: task!.id, response: 'listo' })
    expect(done.status).toBe('completed')
    expect(participants.listMessages().at(-1)?.text).toBe('Task completed: listo')
    expect(gateway.overview()[0]!.machine.id).toBe(machine.id)
  })

  test('repetir el mismo opId de reclamo no reclama tareas nuevas', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    participants.assignTask(id, 'primera')
    const first = gateway.claim(token, { opId: OP(1), instanceName: 'inst' })
    const second = participants.assignTask(id, 'segunda')

    const retry = gateway.claim(token, { opId: OP(1), instanceName: 'inst' })
    expect(retry).toEqual(first)
    expect(participants.listTasks().find(task => task.id === second.id)?.status).toBe('pending')
    expect(statusOf(() => gateway.claim(token, { opId: OP(1), instanceName: 'otra' }))).toBe(409)
  })

  test('repetir completar con el mismo opId no publica dos mensajes', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })

    const first = gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: task.id, response: 'ok' })
    const retry = gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: task.id, response: 'ok' })
    expect(retry).toEqual(first)
    expect(participants.listMessages().filter(m => m.text.startsWith('Task completed'))).toHaveLength(1)
  })

  test('reutilizar un opId con datos distintos da 409', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })
    gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: task.id, response: 'ok' })
    expect(statusOf(() =>
      gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: task.id, response: 'distinto' }),
    )).toBe(409)
  })

  test('exige un opId válido', () => {
    const { gateway, pair } = setup()
    const { token } = pair('Laptop')
    gateway.join(token, { instanceName: 'inst' })
    expect(statusOf(() => gateway.claim(token, { opId: 'corto', instanceName: 'inst' }))).toBe(400)
    expect(statusOf(() => gateway.claim(token, { opId: undefined, instanceName: 'inst' }))).toBe(400)
  })

  test('rechaza una respuesta demasiado larga sin cambiar la tarea', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })
    expect(statusOf(() =>
      gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: task.id, response: 'x'.repeat(3901) }),
    )).toBe(400)
    expect(participants.listTasks()[0]!.status).toBe('claimed')
  })

  test('una laptop no puede completar la tarea de otra', () => {
    const { gateway, participants, pair } = setup()
    const a = pair('Laptop A')
    const b = pair('Laptop B')
    const idA = gateway.join(a.token, { instanceName: 'inst' }).id
    gateway.join(b.token, { instanceName: 'inst' })
    const task = participants.assignTask(idA, 'trabajo de A')
    gateway.claim(a.token, { opId: OP(1), instanceName: 'inst' })
    expect(statusOf(() =>
      gateway.complete(b.token, { opId: OP(1), instanceName: 'inst', taskId: task.id, response: 'robado' }),
    )).toBe(400)
    expect(participants.listTasks()[0]!.status).toBe('claimed')
  })

  test('publica mensajes de la instancia en el Workspace', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    gateway.join(token, { instanceName: 'inst' })
    gateway.postMessage(token, { instanceName: 'inst', text: 'hola desde la laptop' })
    const message = participants.listMessages().at(-1)!
    expect(message.text).toBe('hola desde la laptop')
    expect(message.displayName).toBe('Laptop · inst')
  })
})

describe('LaptopGateway estados reales y límites', () => {
  test('reclamar sin tareas pendientes no deja la instancia ocupada', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    expect(gateway.claim(token, { opId: OP(1), instanceName: 'inst' })).toEqual([])
    const instance = participants.listParticipants().find(item => item.id === id)!
    expect(instance.status).toBe('online')
    expect(instance.activity).toBeUndefined()
  })

  test('el latido mantiene viva la instancia y solo la marca ocupada con una tarea reclamada', () => {
    const { gateway, participants, pair, advance } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    const statusNow = () => participants.listParticipants().find(item => item.id === id)!.status

    advance(50_000)
    expect(gateway.heartbeat(token, 'inst').status).toBe('online')
    advance(50_000) // 100 s después de unirse: solo sigue conectada gracias al latido
    expect(statusNow()).toBe('online')

    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })
    advance(50_000)
    expect(gateway.heartbeat(token, 'inst').status).toBe('busy')
    gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: task.id, response: 'ok' })
    expect(gateway.heartbeat(token, 'inst').status).toBe('online')
  })

  test('al volver tras una desconexión, la laptop cierra su tarea reclamada y nada se reenvía', () => {
    const { gateway, participants, pair, advance } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })

    advance(61_000)
    expect(gateway.overview()[0]!.connection).toBe('offline')
    expect(gateway.overview()[0]!.uncertainTasks).toHaveLength(1)

    expect(gateway.claim(token, { opId: OP(2), instanceName: 'inst' })).toEqual([])
    const overview = gateway.overview()[0]!
    expect(overview.connection).toBe('connected')
    expect(overview.uncertainTasks).toHaveLength(0)
    expect(participants.listTasks()[0]!.status).toBe('claimed')
    expect(gateway.complete(token, { opId: OP(3), instanceName: 'inst', taskId: task.id, response: 'terminé' }).status).toBe('completed')
  })

  test('no admite el estado inactivo porque nunca caduca', () => {
    const { gateway, pair } = setup()
    const { token } = pair('Laptop')
    gateway.join(token, { instanceName: 'inst' })
    expect(statusOf(() => gateway.presence(token, { instanceName: 'inst', status: 'idle' }))).toBe(400)
    expect(gateway.presence(token, { instanceName: 'inst', status: 'busy' }).status).toBe('busy')
  })

  test('limita las instancias por laptop sin impedir reconectar una existente', () => {
    const { gateway, pair } = setup()
    const first = pair('Laptop uno')
    const second = pair('Laptop dos')
    for (let i = 0; i < 10; i++) gateway.join(first.token, { instanceName: `inst-${i}` })
    expect(statusOf(() => gateway.join(first.token, { instanceName: 'inst-extra' }))).toBe(409)
    expect(gateway.join(first.token, { instanceName: 'inst-3' }).status).toBe('online')
    expect(gateway.join(second.token, { instanceName: 'inst-0' }).status).toBe('online')
  })

  test('reclamar o enviar latido sin haberse unido da 400 y no crea la instancia', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    expect(statusOf(() => gateway.claim(token, { opId: OP(1), instanceName: 'sin-unir' }))).toBe(400)
    expect(statusOf(() => gateway.heartbeat(token, 'sin-unir'))).toBe(400)
    expect(participants.listParticipants()).toHaveLength(0)
  })
})

describe('LaptopGateway caché por laptop y recuperación', () => {
  test('la caché de operaciones es por laptop: una laptop muy activa no expulsa los reintentos de otra', () => {
    const { gateway, participants, pair } = setup()
    const a = pair('Laptop A')
    const b = pair('Laptop B')
    const idA = gateway.join(a.token, { instanceName: 'inst' }).id
    gateway.join(b.token, { instanceName: 'inst' })
    participants.assignTask(idA, 'primera')
    const first = gateway.claim(a.token, { opId: OP(1), instanceName: 'inst' })
    expect(first).toHaveLength(1)
    const second = participants.assignTask(idA, 'segunda')

    // B hace más operaciones (600) que la capacidad de la caché global anterior (500).
    for (let i = 0; i < 600; i++) gateway.claim(b.token, { opId: OP(1000 + i), instanceName: 'inst' })

    // El reintento de A con el mismo opId devuelve lo guardado y no reclama la tarea nueva.
    expect(gateway.claim(a.token, { opId: OP(1), instanceName: 'inst' })).toEqual(first)
    expect(participants.listTasks().find(task => task.id === second.id)?.status).toBe('pending')
  })

  test('si el reintento llega tras salir de la caché no reclama de nuevo, y inProgress recupera la tarea', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    expect(gateway.claim(token, { opId: OP(1), instanceName: 'inst' })).toHaveLength(1)

    // 200 operaciones más de la misma laptop sacan la más antigua (tope por laptop: 200).
    for (let i = 2; i <= 201; i++) gateway.claim(token, { opId: OP(i), instanceName: 'inst' })

    // La respuesta original se perdió: el reintento ya no está en caché, pero no reclama nada de nuevo.
    expect(gateway.claim(token, { opId: OP(1), instanceName: 'inst' })).toEqual([])
    expect(participants.listTasks()[0]!.status).toBe('claimed')

    // La laptop recupera, en solo lectura, lo que dejó en curso y decide cómo cerrarlo.
    expect(gateway.inProgress(token, 'inst').map(item => item.id)).toEqual([task.id])
    expect(gateway.complete(token, { opId: OP(500), instanceName: 'inst', taskId: task.id, response: 'terminé' }).status).toBe('completed')
    expect(gateway.inProgress(token, 'inst')).toEqual([])
  })

  test('inProgress es de solo lectura, se limita a la instancia de esa laptop y exige un token válido', () => {
    const { gateway, participants, pair } = setup()
    const a = pair('Laptop A')
    const b = pair('Laptop B')
    const idA = gateway.join(a.token, { instanceName: 'inst' }).id
    const idB = gateway.join(b.token, { instanceName: 'inst' }).id
    const taskA = participants.assignTask(idA, 'de A')
    participants.assignTask(idB, 'de B')
    gateway.claim(a.token, { opId: OP(1), instanceName: 'inst' })

    const before = JSON.stringify(participants.listTasks())
    expect(gateway.inProgress(a.token, 'inst').map(item => item.id)).toEqual([taskA.id])
    expect(gateway.inProgress(b.token, 'inst')).toEqual([]) // la tarea de B sigue pendiente, no en curso
    expect(JSON.stringify(participants.listTasks())).toBe(before)
    expect(statusOf(() => gateway.inProgress('token-inexistente-0123456789', 'inst'))).toBe(401)
    expect(statusOf(() => gateway.inProgress(a.token, '../x'))).toBe(400)
  })

  test('al reunirse con una tarea reclamada en curso la instancia sigue ocupada y no se duplica nada', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })

    // La laptop reinicia su proceso y vuelve a unirse con el mismo nombre de instancia.
    const rejoined = gateway.join(token, { instanceName: 'inst' })
    expect(rejoined.id).toBe(id)
    expect(rejoined.status).toBe('busy')
    expect(rejoined.activity).toBe('working on workspace task')
    expect(participants.listTasks()).toHaveLength(1)
    expect(participants.listTasks()[0]!.status).toBe('claimed')

    gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: task.id, response: 'ok' })
    expect(gateway.join(token, { instanceName: 'inst' }).status).toBe('online')
  })
})

describe('LaptopGateway estado ocupado con varias tareas', () => {
  test('publicar un mensaje con una tarea en curso mantiene la instancia ocupada', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    participants.assignTask(id, 'trabajo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })

    gateway.postMessage(token, { instanceName: 'inst', text: 'avance' })
    const instance = participants.listParticipants().find(item => item.id === id)!
    expect(instance.status).toBe('busy')
    expect(instance.activity).toBe('working on workspace task')
  })

  test('con dos tareas reclamadas, completar una deja la instancia ocupada hasta cerrar la otra', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const first = participants.assignTask(id, 'primera')
    const second = participants.assignTask(id, 'segunda')
    const current = () => participants.listParticipants().find(item => item.id === id)!

    expect(gateway.claim(token, { opId: OP(1), instanceName: 'inst' })).toHaveLength(2)
    gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: first.id, response: 'uno' })
    expect(current().status).toBe('busy')
    expect(gateway.inProgress(token, 'inst').map(item => item.id)).toEqual([second.id])

    gateway.complete(token, { opId: OP(3), instanceName: 'inst', taskId: second.id, response: 'dos' })
    expect(current().status).toBe('online')
    expect(current().activity).toBeUndefined()
  })

  test('un cierre con error libera la instancia, publica el fallo una sola vez y admite reintento', () => {
    const { gateway, participants, pair } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })

    const failure = { opId: OP(2), instanceName: 'inst', taskId: task.id, error: 'no se pudo compilar' }
    const first = gateway.complete(token, failure)
    const retry = gateway.complete(token, failure)
    expect(first.status).toBe('failed')
    expect(retry).toEqual(first)
    expect(participants.listMessages().filter(message => message.text.startsWith('Task failed'))).toHaveLength(1)
    expect(participants.listParticipants().find(item => item.id === id)!.status).toBe('online')
  })

  test('si falla el recálculo del estado, el resultado registrado se devuelve igual y el latido lo corrige', () => {
    const now = () => 1_000_000
    class FlakyParticipants extends WorkspaceParticipants {
      failPresence = false
      override updatePresence(input: Parameters<WorkspaceParticipants['updatePresence']>[0]) {
        if (this.failPresence) throw new Error('presencia no disponible')
        return super.updatePresence(input)
      }
    }
    const store = new LaptopPairingStore(undefined, now)
    const participants = new FlakyParticipants(now)
    const gateway = new LaptopGateway(store, participants)
    const { token } = store.redeem(store.createPairingCode().code, 'Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const first = participants.assignTask(id, 'primera')
    participants.assignTask(id, 'segunda')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })

    participants.failPresence = true
    const done = gateway.complete(token, { opId: OP(2), instanceName: 'inst', taskId: first.id, response: 'uno' })
    expect(done.status).toBe('completed')
    expect(participants.listMessages().at(-1)?.text).toBe('Task completed: uno')

    participants.failPresence = false
    expect(gateway.heartbeat(token, 'inst').status).toBe('busy')
  })
})

describe('LaptopGateway caducidad de tareas pendientes', () => {
  test('una laptop que vuelve tras una larga ausencia no recibe trabajo viejo: la tarea caduca y solo se reclama lo nuevo', () => {
    const { gateway, participants, pair, advance } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const stale = participants.assignTask(id, 'trabajo viejo')

    advance(31 * 60_000)
    expect(gateway.overview()[0]!.connection).toBe('offline')
    expect(gateway.claim(token, { opId: OP(1), instanceName: 'inst' })).toEqual([])
    const expired = participants.listTasks().find(task => task.id === stale.id)!
    expect(expired.status).toBe('failed')
    expect(expired.error).toContain('Expired')
    expect(expired.response).toBeUndefined()

    // Ya volvió a estar conectada: el trabajo nuevo sí se puede asignar y reclamar.
    const fresh = participants.assignTask(id, 'trabajo nuevo')
    expect(gateway.claim(token, { opId: OP(2), instanceName: 'inst' }).map(task => task.id)).toEqual([fresh.id])
    expect(participants.listTasks().map(task => task.status)).toEqual(['failed', 'claimed'])
  })

  test('una tarea de menos de 30 minutos sigue siendo reclamable tras una ausencia corta', () => {
    const { gateway, participants, pair, advance } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo reciente')

    advance(29 * 60_000)
    const claimed = gateway.claim(token, { opId: OP(1), instanceName: 'inst' })
    expect(claimed.map(item => item.id)).toEqual([task.id])
    expect(claimed[0]!.status).toBe('claimed')
  })

  test('las tareas ya reclamadas nunca caducan y se pueden cerrar horas después', () => {
    const { gateway, participants, pair, advance } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo largo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })

    advance(3 * 60 * 60_000)
    expect(gateway.claim(token, { opId: OP(2), instanceName: 'inst' })).toEqual([])
    expect(participants.listTasks()[0]!.status).toBe('claimed')
    expect(gateway.inProgress(token, 'inst').map(item => item.id)).toEqual([task.id])
    const done = gateway.complete(token, { opId: OP(3), instanceName: 'inst', taskId: task.id, response: 'terminé tarde' })
    expect(done.status).toBe('completed')
  })

  test('reclamar solo caduca las tareas pendientes de la propia instancia, nunca las de otra laptop', () => {
    const { gateway, participants, pair, advance } = setup()
    const a = pair('Laptop A')
    const b = pair('Laptop B')
    const idA = gateway.join(a.token, { instanceName: 'inst' }).id
    const idB = gateway.join(b.token, { instanceName: 'inst' }).id
    const taskA = participants.assignTask(idA, 'de A')
    const taskB = participants.assignTask(idB, 'de B')

    advance(31 * 60_000)
    gateway.claim(a.token, { opId: OP(1), instanceName: 'inst' })
    const taskStatus = (taskId: string) => participants.listTasks().find(task => task.id === taskId)!.status
    expect(taskStatus(taskA.id)).toBe('failed')
    expect(taskStatus(taskB.id)).toBe('pending') // B no ha vuelto: su tarea no la toca nadie desde fuera
  })
})

describe('LaptopGateway desconexión y revocación', () => {
  test('el overview refleja paired, connected y offline', () => {
    const { gateway, pair } = setup()
    const { token } = pair('Laptop')
    expect(gateway.overview()[0]!.connection).toBe('paired')
    gateway.join(token, { instanceName: 'inst' })
    expect(gateway.overview()[0]!.connection).toBe('connected')
    gateway.disconnect(token, 'inst')
    expect(gateway.overview()[0]!.connection).toBe('offline')
  })

  test('un latido vencido deja la tarea reclamada como incierta y no la reenvía', () => {
    const { gateway, participants, pair, advance } = setup()
    const { token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })

    advance(61_000)
    const overview = gateway.overview()[0]!
    expect(overview.connection).toBe('offline')
    expect(overview.uncertainTasks.map(item => item.id)).toEqual([task.id])
    expect(() => participants.assignTask(id, 'otra')).toThrow('offline')
    expect(participants.listTasks()[0]!.status).toBe('claimed')
  })

  test('revocar invalida el token, deja offline sus instancias y conserva las tareas inciertas', () => {
    const { gateway, participants, pair } = setup()
    const { machine, token } = pair('Laptop')
    const id = gateway.join(token, { instanceName: 'inst' }).id
    const task = participants.assignTask(id, 'trabajo')
    gateway.claim(token, { opId: OP(1), instanceName: 'inst' })

    expect(gateway.revoke(machine.id)).toBe(true)
    expect(statusOf(() => gateway.postMessage(token, { instanceName: 'inst', text: 'hola' }))).toBe(401)
    expect(statusOf(() => gateway.claim(token, { opId: OP(9), instanceName: 'inst' }))).toBe(401)
    expect(participants.listParticipants()[0]!.status).toBe('offline')
    const overview = gateway.overview()[0]!
    expect(overview.connection).toBe('revoked')
    expect(overview.uncertainTasks.map(item => item.id)).toEqual([task.id])
    expect(gateway.revoke(machine.id)).toBe(false)
  })

  test('si no se puede guardar la revocación, las instancias quedan offline y el error se informa', () => {
    const dir = mkdtempSync(join(tmpdir(), 'laptop-gateway-'))
    try {
      const now = () => 1_000_000
      const store = new LaptopPairingStore(dir, now)
      const participants = new WorkspaceParticipants(now)
      const gateway = new LaptopGateway(store, participants)
      const { machine, token } = store.redeem(store.createPairingCode().code, 'Laptop')
      gateway.join(token, { instanceName: 'inst' })

      rmSync(dir, { recursive: true, force: true }) // simula un disco no disponible
      let thrown: unknown
      try { gateway.revoke(machine.id) } catch (error) { thrown = error }
      expect(thrown).toBeInstanceOf(LaptopPairingError)
      expect((thrown as LaptopPairingError).status).toBe(500)
      expect(statusOf(() => gateway.postMessage(token, { instanceName: 'inst', text: 'hola' }))).toBe(401)
      expect(participants.listParticipants()[0]!.status).toBe('offline')
      expect(gateway.overview()[0]!.connection).toBe('revoked')

      mkdirSync(dir, { recursive: true })
      expect(gateway.revoke(machine.id)).toBe(true)
      expect(new LaptopPairingStore(dir, now).authenticate(token)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
