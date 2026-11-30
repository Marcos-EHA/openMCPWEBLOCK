import { describe, expect, test } from 'bun:test'
import {
  PREFLIGHT_SOURCE_CONCURRENCY,
  classifyMasterPortError,
  findReservedPortRange,
  formatAgo,
  formatPreflightReport,
  parseExcludedPortRanges,
  runLaunchPreflight,
  type LaunchPreflightReport,
  type LaunchPreflightRequest,
  type PreflightCheck,
  type PreflightExtensionQuery,
  type PreflightLaunchEvent,
  type PreflightProbes,
  type PreflightSource,
} from './launchPreflight.js'

const GIB = 1024 ** 3
const NOW = 10_000_000

function source(overrides: Partial<PreflightSource> = {}): PreflightSource {
  return { id: 'antoarena', name: 'AntoArena', debugPort: 9429, platformId: 'arena', ...overrides }
}

/** Sensores inventados: por defecto todo está sano. Cada prueba cambia solo lo que le interesa. */
function makeProbes(overrides: Partial<PreflightProbes> = {}, registry: PreflightSource[] = [source()]): PreflightProbes {
  return {
    now: () => NOW,
    freeMemoryBytes: () => 8 * GIB,
    platformUrl: platformId => `https://example.test/${platformId}`,
    chrome: async () => ({ found: true, path: 'C:/Chrome/chrome.exe' }),
    reservedPortRanges: async () => [],
    masterSource: async id => {
      const found = registry.find(item => item.id === id)
      if (!found) throw new Error(`Master Session source "${id}" was not found.`)
      return found
    },
    port: async () => ({ state: 'free' }),
    profile: async item => ({ path: `C:/data/${item.id}`, exists: true, hasSavedData: true }),
    chromeProcessesUsingProfile: async () => [],
    extension: async () => ({ state: 'ready', label: 'Build local 1.0' }),
    launchHistory: async () => [],
    ...overrides,
  }
}

function event(status: string, ageMs: number, detail = ''): PreflightLaunchEvent {
  return { status, detail, timestamp: NOW - ageMs }
}

function master(ids: string[] = ['antoarena'], extra: Partial<LaunchPreflightRequest> = {}): LaunchPreflightRequest {
  return { target: 'master', masterSessionSourceIds: ids, ...extra }
}

function find(report: LaunchPreflightReport, id: string, subject?: string): PreflightCheck {
  const hit = report.checks.find(check => check.id === id && (subject === undefined || check.subject === subject))
  if (!hit) throw new Error(`No hay revisión "${id}". Hay: ${report.checks.map(check => check.id).join(', ')}`)
  return hit
}

function has(report: LaunchPreflightReport, id: string): boolean {
  return report.checks.some(check => check.id === id)
}

describe('runLaunchPreflight · cuenta Master', () => {
  test('todo sano: listo, sin avisos ni errores', async () => {
    const report = await runLaunchPreflight(master(), makeProbes())

    expect(report.verdict).toBe('ready')
    expect(report.counts).toEqual({ ok: report.checks.length, warning: 0, error: 0 })
    expect(report.sources).toEqual([{ id: 'antoarena', name: 'AntoArena', verdict: 'ready', willOpenNewChrome: true }])
    expect(report.summary).toBe('Todo listo para abrir la cuenta.')
    expect(find(report, 'master.port').title).toBe('Puerto 9429 libre')
  })

  test('puerto ocupado por otro Chrome: error y veredicto bloqueado', async () => {
    const probes = makeProbes({
      port: async () => ({
        state: 'conflict',
        message: 'Port 9429 is serving a Chrome process that does not use the registered profile',
      }),
    })
    const report = await runLaunchPreflight(master(), probes)
    const port = find(report, 'master.port')

    expect(port.level).toBe('error')
    expect(port.action).toBeTruthy()
    expect(port.technical).toContain('does not use the registered profile')
    expect(report.verdict).toBe('blocked')
    expect(report.sources[0]).toMatchObject({ verdict: 'blocked', willOpenNewChrome: false })
    expect(report.summary).toContain('1 problema')
  })

  test('cuenta ya abierta: se reutiliza y no cuenta para la memoria', async () => {
    const probes = makeProbes({ port: async () => ({ state: 'reusable' }), freeMemoryBytes: () => 0 })
    const report = await runLaunchPreflight(master(), probes)

    expect(find(report, 'master.port').title).toBe('La cuenta ya está abierta')
    expect(find(report, 'general.memory').level).toBe('ok')
    expect(report.sources[0]?.willOpenNewChrome).toBe(false)
    expect(report.verdict).toBe('ready')
  })

  test('puerto que responde pero no se sabe de quién es: aviso, no error', async () => {
    const probes = makeProbes({ port: async () => ({ state: 'unverified', message: 'Could not verify the Chrome profile' }) })
    const report = await runLaunchPreflight(master(), probes)

    expect(find(report, 'master.port').level).toBe('warning')
    expect(find(report, 'master.port').technical).toContain('Could not verify')
    expect(report.verdict).toBe('caution')
  })

  test('perfil abierto por otro Chrome sin puerto de control: error con los números de proceso', async () => {
    const probes = makeProbes({ chromeProcessesUsingProfile: async () => [4242, 77] })
    const report = await runLaunchPreflight(master(), probes)
    const inUse = find(report, 'master.profile-in-use')

    expect(inUse.level).toBe('error')
    expect(inUse.detail).toContain('4242')
    expect(inUse.detail).toContain('77')
    expect(report.verdict).toBe('blocked')
  })

  test('el perfil solo se mira si el puerto está libre y la carpeta existe', async () => {
    let calls = 0
    const countCalls = async (): Promise<number[]> => {
      calls += 1
      return []
    }
    await runLaunchPreflight(master(), makeProbes({ port: async () => ({ state: 'reusable' }), chromeProcessesUsingProfile: countCalls }))
    await runLaunchPreflight(
      master(),
      makeProbes({
        profile: async item => ({ path: `C:/data/${item.id}`, exists: false, hasSavedData: false }),
        chromeProcessesUsingProfile: countCalls,
      }),
    )
    expect(calls).toBe(0)
  })

  test('un sensor que falla es un aviso: nunca un error ni una excepción', async () => {
    const probes = makeProbes({
      chromeProcessesUsingProfile: async () => {
        throw new Error('powershell no respondió')
      },
      launchHistory: () => {
        throw new Error('fallo síncrono')
      },
    })
    const report = await runLaunchPreflight(master(), probes)

    expect(find(report, 'master.profile-in-use').level).toBe('warning')
    expect(find(report, 'master.profile-in-use').technical).toContain('powershell')
    expect(find(report, 'master.history').level).toBe('warning')
    expect(report.verdict).toBe('caution')
  })

  test('un sensor colgado se corta por tiempo y queda como aviso', async () => {
    const probes = makeProbes({ launchHistory: () => new Promise<PreflightLaunchEvent[]>(() => {}) })
    const started = Date.now()
    const report = await runLaunchPreflight(master(), probes, { probeTimeoutMs: 40 })

    expect(Date.now() - started).toBeLessThan(2_000)
    const history = find(report, 'master.history')
    expect(history.level).toBe('warning')
    expect(history.technical).toContain('tardó')
    expect(report.verdict).toBe('caution')
  })

  test('cuenta inexistente: error propio y las demás se revisan igual', async () => {
    const report = await runLaunchPreflight(master(['fantasma', 'antoarena']), makeProbes())

    expect(find(report, 'master.registered', 'fantasma').level).toBe('error')
    expect(find(report, 'master.port', 'antoarena').level).toBe('ok')
    expect(report.sources.map(item => [item.id, item.verdict])).toEqual([
      ['fantasma', 'blocked'],
      ['antoarena', 'ready'],
    ])
    expect(report.verdict).toBe('blocked')
  })

  test('ids repetidos o en blanco se revisan una sola vez', async () => {
    const report = await runLaunchPreflight(master(['antoarena', ' antoarena ', '', '  ']), makeProbes())
    expect(report.sources).toHaveLength(1)
  })

  test('sin cuentas elegidas (o lista mal formada): error general y sin revisiones por cuenta', async () => {
    const empty = await runLaunchPreflight(master([]), makeProbes())
    expect(find(empty, 'general.selection').level).toBe('error')
    expect(empty.sources).toEqual([])
    expect(has(empty, 'general.memory')).toBe(false)
    expect(empty.verdict).toBe('blocked')

    const malformed = await runLaunchPreflight(
      { target: 'master', masterSessionSourceIds: 'antoarena' as unknown as string[] },
      makeProbes(),
    )
    expect(find(malformed, 'general.selection').level).toBe('error')
  })

  test('perfil inexistente o vacío: aviso de que habrá que iniciar sesión', async () => {
    const missing = await runLaunchPreflight(
      master(),
      makeProbes({ profile: async item => ({ path: `C:/data/${item.id}`, exists: false, hasSavedData: false }) }),
    )
    expect(find(missing, 'master.profile').level).toBe('warning')
    expect(find(missing, 'master.profile').title).toBe('La cuenta todavía no tiene perfil')
    expect(has(missing, 'master.profile-in-use')).toBe(false)

    const empty = await runLaunchPreflight(
      master(),
      makeProbes({ profile: async item => ({ path: `C:/data/${item.id}`, exists: true, hasSavedData: false }) }),
    )
    expect(find(empty, 'master.profile').title).toBe('El perfil de la cuenta está vacío')
    expect(find(empty, 'master.profile').detail).toContain('arena')
  })

  test('puerto reservado por Windows: error; con la cuenta ya abierta no se mira', async () => {
    const reserved = { reservedPortRanges: async () => [{ start: 9400, end: 9450 }] }
    const blocked = await runLaunchPreflight(master(), makeProbes(reserved))
    expect(find(blocked, 'master.port-reserved').level).toBe('error')
    expect(find(blocked, 'master.port-reserved').detail).toContain('9400')
    expect(blocked.verdict).toBe('blocked')

    const open = await runLaunchPreflight(master(), makeProbes({ ...reserved, port: async () => ({ state: 'reusable' }) }))
    expect(has(open, 'master.port-reserved')).toBe(false)
  })

  test('si el sensor de puertos reservados falla, se ignora sin avisos', async () => {
    const report = await runLaunchPreflight(
      master(),
      makeProbes({
        reservedPortRanges: async () => {
          throw new Error('netsh no existe')
        },
      }),
    )
    expect(report.verdict).toBe('ready')
  })

  test('si el sensor de plataforma no la conoce: error', async () => {
    const report = await runLaunchPreflight(master(), makeProbes({ platformUrl: () => undefined }))
    expect(find(report, 'master.platform').level).toBe('error')
    expect(report.verdict).toBe('blocked')
  })

  test('si ya se está lanzando esa cuenta, avisa', async () => {
    const busy = await runLaunchPreflight(master(), makeProbes({ sourcesBeingLaunched: async () => ['antoarena'] }))
    expect(find(busy, 'master.launch-running').level).toBe('warning')

    const other = await runLaunchPreflight(master(), makeProbes({ sourcesBeingLaunched: async () => ['otra'] }))
    expect(has(other, 'master.launch-running')).toBe(false)
  })

  test('una cuenta con un fallo inesperado no tumba la revisión de las demás', async () => {
    const registry = [source({ id: 'a', debugPort: 9500 }), source({ id: 'b', debugPort: 9501 })]
    const probes = makeProbes({ port: async item => (item.id === 'a' ? (null as never) : { state: 'free' }) }, registry)
    const report = await runLaunchPreflight(master(['a', 'b']), probes)

    expect(find(report, 'master.internal', 'a').level).toBe('warning')
    expect(find(report, 'master.port', 'b').level).toBe('ok')
    expect(report.verdict).toBe('caution')
  })

  test('revisa pocas cuentas a la vez para no saturar el equipo', async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `cuenta${index}`)
    const registry = ids.map((id, index) => source({ id, name: id, debugPort: 9500 + index }))
    let active = 0
    let peak = 0
    const probes = makeProbes(
      {
        port: async () => {
          active += 1
          peak = Math.max(peak, active)
          await new Promise(resolve => setTimeout(resolve, 5))
          active -= 1
          return { state: 'free' }
        },
      },
      registry,
    )
    const report = await runLaunchPreflight(master(ids), probes)

    expect(report.sources).toHaveLength(12)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(PREFLIGHT_SOURCE_CONCURRENCY)
  })
})

describe('extensión SuperAssistant', () => {
  const noBuild: Partial<PreflightProbes> = {
    extension: async () => ({ state: 'missing', label: '', detail: 'No hay build local.' }),
  }

  test('sin build: error; con la cuenta ya abierta baja a aviso', async () => {
    const closed = await runLaunchPreflight(master(), makeProbes(noBuild))
    expect(find(closed, 'master.extension').level).toBe('error')
    expect(find(closed, 'master.extension').detail).toContain('No hay build local.')
    expect(closed.verdict).toBe('blocked')

    const open = await runLaunchPreflight(master(), makeProbes({ ...noBuild, port: async () => ({ state: 'reusable' }) }))
    expect(find(open, 'master.extension').level).toBe('warning')
  })

  test('build sin soporte de la plataforma: error que nombra la plataforma', async () => {
    const report = await runLaunchPreflight(
      master(),
      makeProbes({ extension: async () => ({ state: 'unsupported', label: 'build 0.9' }) }),
    )
    const check = find(report, 'master.extension')
    expect(check.level).toBe('error')
    expect(check.title).toBe('La extensión no incluye soporte para arena')
  })

  test('extensión sin poder confirmar: aviso', async () => {
    const report = await runLaunchPreflight(
      master(),
      makeProbes({ extension: async () => ({ state: 'unknown', label: 'sin ruta', detail: 'No está en las rutas del proyecto.' }) }),
    )
    expect(find(report, 'master.extension').level).toBe('warning')
    expect(find(report, 'master.extension').detail).toContain('rutas del proyecto')
  })

  test('si no se prepara SuperAssistant, no se revisa la extensión', async () => {
    let calls = 0
    const report = await runLaunchPreflight(
      master(['antoarena'], { prepareSuperAssistant: false }),
      makeProbes({
        extension: async () => {
          calls += 1
          return { state: 'ready', label: '' }
        },
      }),
    )
    expect(calls).toBe(0)
    expect(has(report, 'master.extension')).toBe(false)
  })

  test('la versión fijada de la cuenta viaja al sensor', async () => {
    let query: PreflightExtensionQuery | undefined
    await runLaunchPreflight(
      master(),
      makeProbes(
        {
          extension: async asked => {
            query = asked
            return { state: 'ready', label: 'x' }
          },
        },
        [source({ extensionVersion: 'estable-2026-11-28' })],
      ),
    )
    expect(query).toEqual({ extensionVersion: 'estable-2026-11-28', platformId: 'arena' })
  })
})

describe('memoria y Chrome', () => {
  test('memoria justa: aviso con las cifras', async () => {
    const report = await runLaunchPreflight(master(), makeProbes({ freeMemoryBytes: () => 2 * GIB }))
    const memory = find(report, 'general.memory')

    expect(memory.level).toBe('warning')
    expect(memory.detail).toContain('2,5 GB')
    expect(memory.detail).toContain('2,0 GB')
    expect(report.verdict).toBe('caution')
  })

  test('varias cuentas nuevas piden memoria para cada una', async () => {
    const registry = ['a', 'b', 'c'].map((id, index) => source({ id, name: id, debugPort: 9500 + index }))
    const report = await runLaunchPreflight(master(['a', 'b', 'c']), makeProbes({}, registry))
    const memory = find(report, 'general.memory')

    expect(memory.level).toBe('ok')
    expect(memory.detail).toContain('5,5 GB')
  })

  test('solo cuentan las ventanas nuevas: una abierta y otra cerrada piden memoria para una', async () => {
    const registry = [source({ id: 'a', debugPort: 9500 }), source({ id: 'b', debugPort: 9501 })]
    const probes = makeProbes(
      {
        port: async item => (item.id === 'a' ? { state: 'reusable' } : { state: 'free' }),
        freeMemoryBytes: () => 2 * GIB,
      },
      registry,
    )
    const report = await runLaunchPreflight(master(['a', 'b']), probes)

    expect(find(report, 'general.memory').title).toBe('Memoria justa para abrir 1 ventana')
    expect(report.sources.map(item => item.willOpenNewChrome)).toEqual([false, true])
  })

  test('Chrome ausente: error que explica qué hacer', async () => {
    const report = await runLaunchPreflight(master(), makeProbes({ chrome: async () => ({ found: false, path: 'chrome' }) }))
    const chrome = find(report, 'general.chrome')

    expect(chrome.level).toBe('error')
    expect(chrome.action).toContain('CHROME_PATH')
    expect(report.verdict).toBe('blocked')
  })
})

describe('historial de lanzamientos', () => {
  const withHistory = (events: PreflightLaunchEvent[]) => makeProbes({ launchHistory: async () => events })

  test('pide el historial con el id que usa el Workspace', async () => {
    const asked: string[] = []
    await runLaunchPreflight(
      master(),
      makeProbes({
        launchHistory: async id => {
          asked.push(id)
          return []
        },
      }),
    )
    expect(asked).toEqual(['master-session:antoarena'])
  })

  test('sin historial no se dice nada', async () => {
    expect(has(await runLaunchPreflight(master(), withHistory([])), 'master.history')).toBe(false)
  })

  test('último lanzamiento correcto: ok con la antigüedad', async () => {
    const report = await runLaunchPreflight(master(), withHistory([event('ready', 5 * 60_000)]))
    const history = find(report, 'master.history')

    expect(history.level).toBe('ok')
    expect(history.detail).toContain('hace 5 min')
  })

  test('último lanzamiento fallido: aviso, con el motivo técnico aparte', async () => {
    const report = await runLaunchPreflight(
      master(),
      withHistory([event('failed', 3_600_000, 'Mensaje no enviado · Master Session is not open')]),
    )
    const history = find(report, 'master.history')

    expect(history.level).toBe('warning')
    expect(history.title).toBe('El último lanzamiento falló')
    expect(history.detail).toContain('hace 1 h')
    expect(history.technical).toContain('is not open')
    expect(report.verdict).toBe('caution')
  })

  test('varios fallos seguidos lo dicen en el título', async () => {
    const report = await runLaunchPreflight(
      master(),
      withHistory([event('failed', 1_000), event('failed', 60_000), event('failed', 120_000), event('ready', 600_000)]),
    )
    expect(find(report, 'master.history').title).toBe('Los últimos 3 lanzamientos fallaron')
  })

  test('lanzamiento en curso reciente frente a uno que quedó a medias', async () => {
    const fresh = await runLaunchPreflight(master(), withHistory([event('starting', 30_000)]))
    expect(find(fresh, 'master.history').title).toBe('Ya hay un lanzamiento en curso')

    const stale = await runLaunchPreflight(master(), withHistory([event('preparing', 10 * 60_000)]))
    expect(find(stale, 'master.history').title).toBe('Un lanzamiento anterior quedó a medias')
  })

  test('lanzamiento sin confirmar: aviso', async () => {
    const report = await runLaunchPreflight(master(), withHistory([event('unknown', 60_000, 'ACK de inicio no confirmado')]))
    expect(find(report, 'master.history').title).toBe('El último lanzamiento no se pudo confirmar')
    expect(find(report, 'master.history').level).toBe('warning')
  })
})

describe('otros tipos de lanzamiento y garantías', () => {
  test('Relay: revisa Chrome, memoria y extensión, y avisa del alcance', async () => {
    const report = await runLaunchPreflight({ target: 'relay', instanceCount: 3, platformId: 'chatgpt' }, makeProbes())

    expect(report.checks.map(check => check.id).sort()).toEqual([
      'general.chrome',
      'general.memory',
      'general.scope',
      'relay.extension',
    ])
    expect(find(report, 'general.memory').detail).toContain('5,5 GB')
    expect(report.sources).toEqual([])
    expect(report.summary).toBe('Todo listo para lanzar.')
  })

  test('Perfil Maestro de navegador: solo Chrome y memoria', async () => {
    const report = await runLaunchPreflight({ target: 'profile-master' }, makeProbes())
    expect(report.checks.map(check => check.id).sort()).toEqual(['general.chrome', 'general.memory', 'general.scope'])
  })

  test('tipo local: solo avisa del alcance y no inventa problemas', async () => {
    const report = await runLaunchPreflight({ target: 'local' }, makeProbes())
    expect(report.checks.map(check => check.id)).toEqual(['general.scope'])
    expect(report.verdict).toBe('ready')
  })

  test('los errores van primero, luego los avisos y al final lo que está bien', async () => {
    const probes = makeProbes({
      port: async () => ({ state: 'conflict', message: 'x' }),
      launchHistory: async () => [event('failed', 1_000)],
    })
    const levels = (await runLaunchPreflight(master(), probes)).checks.map(check => check.level)

    expect(levels.lastIndexOf('error')).toBeLessThan(levels.indexOf('warning'))
    expect(levels.lastIndexOf('warning')).toBeLessThan(levels.indexOf('ok'))
  })

  test('el informe es JSON puro (viaja tal cual por la ruta del servidor)', async () => {
    const report = await runLaunchPreflight(
      master(['antoarena', 'fantasma']),
      makeProbes({ launchHistory: async () => [event('failed', 1_000, 'x')] }),
    )
    expect(JSON.parse(JSON.stringify(report))).toEqual(report)
  })

  test('una solicitud malformada devuelve un aviso general en vez de lanzar', async () => {
    const report = await runLaunchPreflight(null as unknown as LaunchPreflightRequest, makeProbes())

    expect(report.checks.map(check => check.id)).toEqual(['general.internal'])
    expect(report.verdict).toBe('caution')
  })

  test('mide su duración con el reloj de los sensores', async () => {
    let tick = 1_000
    const report = await runLaunchPreflight(
      master(),
      makeProbes({
        now: () => {
          tick += 250
          return tick
        },
      }),
    )
    expect(report.generatedAt).toBeGreaterThan(0)
    expect(report.durationMs).toBeGreaterThan(0)
  })
})

describe('ayudas puras', () => {
  test('parseExcludedPortRanges lee la salida de netsh en inglés y en español', () => {
    const english = [
      'Protocol tcp Port Exclusion Ranges',
      '',
      'Start Port    End Port',
      '----------    --------',
      '      1424        1523',
      '      9400        9450     *',
      '',
      '* - Administered port exclusions.',
    ].join('\n')
    expect(parseExcludedPortRanges(english)).toEqual([
      { start: 1424, end: 1523 },
      { start: 9400, end: 9450 },
    ])

    const spanish = [
      'Intervalos de exclusión de puertos del protocolo tcp',
      '',
      'Puerto inicial    Puerto final',
      '---------------    ------------',
      '      5357        5357',
    ].join('\r\n')
    expect(parseExcludedPortRanges(spanish)).toEqual([{ start: 5357, end: 5357 }])
    expect(parseExcludedPortRanges('')).toEqual([])
  })

  test('findReservedPortRange devuelve el rango que contiene el puerto', () => {
    const ranges = [
      { start: 1424, end: 1523 },
      { start: 9400, end: 9450 },
    ]
    expect(findReservedPortRange(9429, ranges)).toEqual({ start: 9400, end: 9450 })
    expect(findReservedPortRange(9451, ranges)).toBeNull()
    expect(findReservedPortRange(9429, [])).toBeNull()
  })

  test('classifyMasterPortError distingue el choque seguro de la duda', () => {
    expect(
      classifyMasterPortError(
        'Port 9429 is serving a Chrome process that does not use the registered profile for Master Session "AntoArena".',
      ),
    ).toBe('conflict')
    expect(classifyMasterPortError('Could not verify the Chrome profile serving Master Session "AntoArena" on port 9429: boom')).toBe(
      'unverified',
    )
  })

  test('formatAgo', () => {
    expect(formatAgo(10_000)).toBe('hace unos segundos')
    expect(formatAgo(5 * 60_000)).toBe('hace 5 min')
    expect(formatAgo(3 * 3_600_000)).toBe('hace 3 h')
    expect(formatAgo(24 * 3_600_000)).toBe('hace 1 día')
    expect(formatAgo(2 * 24 * 3_600_000)).toBe('hace 2 días')
    expect(formatAgo(-5_000)).toBe('hace unos segundos')
  })

  test('formatPreflightReport resume el veredicto y cada revisión con su acción', async () => {
    const report = await runLaunchPreflight(master(), makeProbes({ port: async () => ({ state: 'conflict', message: 'x' }) }))
    const text = formatPreflightReport(report)

    expect(text.split('\n')[0]).toContain('CON PROBLEMAS')
    expect(text).toContain('✖ [antoarena] El puerto 9429 está ocupado')
    expect(text).toContain('→ ')
    expect(text).toContain('✔ ')
  })
})
