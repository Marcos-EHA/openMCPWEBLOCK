import { describe, expect, test } from 'bun:test'
import {
  runLaunchPreflight,
  type PreflightNetworkQuery,
  type PreflightNetworkState,
  type PreflightProbes,
} from './launchPreflight.js'
import { probeNetworkReachability, type NetworkProbeDeps } from './launchPreflightSystem.js'

const GIB = 1024 ** 3

/** Sensores inventados: todo sano. La URL lleva ruta y parámetros a propósito, para comprobar que solo se usa el origen. */
function makeProbes(overrides: Partial<PreflightProbes> = {}): PreflightProbes {
  return {
    now: () => 10_000_000,
    freeMemoryBytes: () => 8 * GIB,
    platformUrl: platformId => `https://example.test/${platformId}/chat?token=secreto`,
    chrome: async () => ({ found: true, path: 'C:/Chrome/chrome.exe' }),
    reservedPortRanges: async () => [],
    masterSource: async id => {
      throw new Error(`no existe ${id}`)
    },
    port: async () => ({ state: 'free' }),
    profile: async item => ({ path: `C:/data/${item.id}`, exists: true, hasSavedData: true }),
    chromeProcessesUsingProfile: async () => [],
    extension: async () => ({ state: 'ready', label: 'Build local 1.0' }),
    launchHistory: async () => [],
    ...overrides,
  }
}

const RELAY = { target: 'relay' as const, platformId: 'arena' }

function networkState(overrides: Partial<PreflightNetworkState> = {}): PreflightNetworkState {
  return {
    mcpServer: { state: 'reachable', latencyMs: 12, detail: 'puerto 8080' },
    platforms: [{ origin: 'https://example.test', state: 'reachable', latencyMs: 200, detail: 'HTTP 200' }],
    ...overrides,
  }
}

describe('runLaunchPreflight · revision de red', () => {
  test('sin sensor de red: no aparece ninguna revision de red y nada se rompe', async () => {
    const report = await runLaunchPreflight(RELAY, makeProbes())

    expect(report.checks.some(check => check.id.startsWith('general.network'))).toBe(false)
    expect(report.verdict).toBe('ready')
  })

  test('todo responde: dos revisiones en orden y veredicto listo', async () => {
    const report = await runLaunchPreflight(RELAY, makeProbes({ network: async () => networkState() }))
    const mcp = report.checks.find(check => check.id === 'general.network.mcp')
    const platform = report.checks.find(check => check.id === 'general.network.platform')

    expect(mcp?.level).toBe('ok')
    expect(mcp?.title).toBe('El servidor MCP local responde')
    expect(platform?.level).toBe('ok')
    expect(platform?.title).toBe('example.test responde')
    expect(report.verdict).toBe('ready')
  })

  test('al sensor solo le llegan origenes: sin ruta ni parametros', async () => {
    let received: PreflightNetworkQuery | undefined
    await runLaunchPreflight(
      RELAY,
      makeProbes({
        network: async query => {
          received = query
          return networkState()
        },
      }),
    )

    expect(received?.platformUrls).toEqual(['https://example.test'])
    expect(JSON.stringify(received)).not.toContain('secreto')
  })

  test('servidor MCP local caido: aviso con accion, no error ni bloqueo', async () => {
    const probes = makeProbes({
      network: async () => networkState({ mcpServer: { state: 'unreachable', latencyMs: 5, detail: 'puerto 8080: ECONNREFUSED' } }),
    })
    const report = await runLaunchPreflight(RELAY, probes)
    const mcp = report.checks.find(check => check.id === 'general.network.mcp')

    expect(mcp?.level).toBe('warning')
    expect(mcp?.title).toBe('El servidor MCP local no responde')
    expect(mcp?.action).toBeTruthy()
    expect(mcp?.technical).toContain('ECONNREFUSED')
    expect(report.verdict).toBe('caution')
  })

  test('plataforma inalcanzable: aviso (nunca error) porque una VPN puede falsear la prueba', async () => {
    const probes = makeProbes({
      network: async () =>
        networkState({ platforms: [{ origin: 'https://example.test', state: 'unreachable', detail: 'tiempo de espera agotado' }] }),
    })
    const report = await runLaunchPreflight(RELAY, probes)
    const platform = report.checks.find(check => check.id === 'general.network.platform')

    expect(platform?.level).toBe('warning')
    expect(platform?.title).toBe('No llego a example.test')
    expect(platform?.action).toBeTruthy()
    expect(report.counts.error).toBe(0)
    expect(report.verdict).toBe('caution')
  })

  test('plataforma lenta: aviso por encima de 3 s, correcto justo en 3 s', async () => {
    const withLatency = (latencyMs: number) =>
      makeProbes({
        network: async () =>
          networkState({ platforms: [{ origin: 'https://example.test', state: 'reachable', latencyMs, detail: 'HTTP 200' }] }),
      })
    const slow = await runLaunchPreflight(RELAY, withLatency(3_500))
    const limit = await runLaunchPreflight(RELAY, withLatency(3_000))

    expect(slow.checks.find(check => check.id === 'general.network.platform')?.title).toBe('Conexión lenta con example.test')
    expect(slow.verdict).toBe('caution')
    expect(limit.checks.find(check => check.id === 'general.network.platform')?.level).toBe('ok')
  })

  test('estado desconocido: se dice que no se pudo comprobar, sin dar nada por roto', async () => {
    const probes = makeProbes({
      network: async () => networkState({ mcpServer: { state: 'unknown', detail: 'puerto 8080: HTTP 500' } }),
    })
    const report = await runLaunchPreflight(RELAY, probes)
    const mcp = report.checks.find(check => check.id === 'general.network.mcp')

    expect(mcp).toBeDefined()
    expect(mcp?.level).not.toBe('error')
    expect(report.verdict).not.toBe('blocked')
  })

  test('el sensor de red lanza una excepcion: el informe sale igual y no se bloquea', async () => {
    const probes = makeProbes({
      network: async () => {
        throw new Error('fallo inesperado del sensor')
      },
    })
    const report = await runLaunchPreflight(RELAY, probes)

    expect(report.checks.some(check => check.id === 'general.network')).toBe(true)
    expect(report.verdict).not.toBe('blocked')
    expect(report.counts.error).toBe(0)
  })
})

describe('probeNetworkReachability · sensor real con fetch falso', () => {
  function makeDeps(fetchImpl: NetworkProbeDeps['fetchImpl'], extra: Partial<NetworkProbeDeps> = {}): NetworkProbeDeps {
    return { fetchImpl, mcpPort: () => 8080, timeoutMs: 1_000, ...extra }
  }
  const reply = (status: number) => new Response(null, { status })
  function coded(code: string): Error {
    return Object.assign(new Error('detalle interno con https://example.test/secreto'), { code })
  }

  test('todo responde: GET al estado local y HEAD solo al origen', async () => {
    const calls: Array<{ url: string; method: string | undefined }> = []
    const deps = makeDeps(async (url, init) => {
      calls.push({ url, method: init.method })
      return reply(200)
    })
    const state = await probeNetworkReachability({ platformUrls: ['https://example.test/ruta?x=1'] }, deps)

    expect(state.mcpServer.state).toBe('reachable')
    expect(state.platforms).toHaveLength(1)
    expect(state.platforms[0]).toMatchObject({ origin: 'https://example.test', state: 'reachable' })
    expect(calls).toContainEqual({ url: 'http://127.0.0.1:8080/status', method: 'GET' })
    expect(calls).toContainEqual({ url: 'https://example.test/', method: 'HEAD' })
  })

  test('cualquier respuesta HTTP de la plataforma (403 incluido) prueba que hay camino', async () => {
    const deps = makeDeps(async url => (url.startsWith('http://127.0.0.1') ? reply(200) : reply(403)))
    const state = await probeNetworkReachability({ platformUrls: ['https://example.test'] }, deps)

    expect(state.platforms[0]?.state).toBe('reachable')
    expect(state.platforms[0]?.detail).toBe('HTTP 403')
  })

  test('origenes repetidos y direcciones invalidas se descartan', async () => {
    const deps = makeDeps(async () => reply(200))
    const state = await probeNetworkReachability(
      { platformUrls: ['https://example.test/a', 'https://example.test/b?q=1', 'no-es-una-url', 'ftp://otro.test/x'] },
      deps,
    )

    expect(state.platforms.map(item => item.origin)).toEqual(['https://example.test'])
  })

  test('tope de 8 destinos aunque lleguen muchos', async () => {
    let requests = 0
    const deps = makeDeps(async () => {
      requests += 1
      return reply(200)
    })
    const urls = Array.from({ length: 12 }, (_, index) => `https://host${index}.test/`)
    const state = await probeNetworkReachability({ platformUrls: urls }, deps)

    expect(state.platforms).toHaveLength(8)
    expect(requests).toBe(9)
  })

  test('fallo con codigo: inalcanzable, con el codigo y sin filtrar la URL ni el mensaje original', async () => {
    const deps = makeDeps(async () => {
      throw coded('ECONNREFUSED')
    })
    const state = await probeNetworkReachability({ platformUrls: ['https://example.test'] }, deps)

    expect(state.mcpServer).toMatchObject({ state: 'unreachable', detail: 'puerto 8080: ECONNREFUSED' })
    expect(state.platforms[0]).toMatchObject({ state: 'unreachable', detail: 'ECONNREFUSED' })
    expect(JSON.stringify(state)).not.toContain('secreto')
  })

  test('fallo sin codigo reconocible: frase fija generica', async () => {
    const deps = makeDeps(async () => {
      throw new Error('algo raro con https://example.test/secreto')
    })
    const state = await probeNetworkReachability({ platformUrls: [] }, deps)

    expect(state.mcpServer.detail).toBe('puerto 8080: fallo de red')
    expect(JSON.stringify(state)).not.toContain('secreto')
  })

  test('tiempo agotado: la peticion se cancela y se informa en llano', async () => {
    const deps = makeDeps(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('cancelado'), { name: 'AbortError' })))
        }),
      { timeoutMs: 20 },
    )
    const state = await probeNetworkReachability({ platformUrls: [] }, deps)

    expect(state.mcpServer.state).toBe('unreachable')
    expect(state.mcpServer.detail).toContain('tiempo de espera agotado')
  })

  test('el servidor local responde con HTTP 500: desconocido, no caido', async () => {
    const deps = makeDeps(async () => reply(500))
    const state = await probeNetworkReachability({ platformUrls: [] }, deps)

    expect(state.mcpServer).toMatchObject({ state: 'unknown', detail: 'puerto 8080: HTTP 500' })
  })

  test('MCP_PORT invalido: desconocido y sin lanzar ninguna peticion local', async () => {
    const calls: string[] = []
    const deps = makeDeps(
      async url => {
        calls.push(url)
        return reply(200)
      },
      {
        mcpPort: () => {
          throw new Error('MCP_PORT invalido')
        },
      },
    )
    const state = await probeNetworkReachability({ platformUrls: [] }, deps)

    expect(state.mcpServer.state).toBe('unknown')
    expect(calls).toEqual([])
  })

  test('consulta mal formada: devuelve igual un resultado sin lanzar', async () => {
    const deps = makeDeps(async () => reply(200))
    const state = await probeNetworkReachability({} as unknown as PreflightNetworkQuery, deps)

    expect(state.platforms).toEqual([])
    expect(state.mcpServer.state).toBe('reachable')
  })
})
