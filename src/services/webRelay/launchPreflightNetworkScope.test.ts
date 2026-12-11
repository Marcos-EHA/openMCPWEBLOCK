import {
  originOfUrl,
  runLaunchPreflight,
  uniqueOrigins,
  type LaunchPreflightRequest,
  type PreflightNetworkQuery,
  type PreflightNetworkState,
  type PreflightProbes,
  type PreflightSource,
} from './launchPreflight.js'

import { describe, expect, test } from 'bun:test'

const GIB = 1024 ** 3

function source(overrides: Partial<PreflightSource> = {}): PreflightSource {
  return { id: 'antoarena', name: 'AntoArena', debugPort: 9429, platformId: 'arena', ...overrides }
}

function healthyNetwork(origins: string[] = ['https://example.test']): PreflightNetworkState {
  return {
    mcpServer: { state: 'reachable', latencyMs: 12 },
    platforms: origins.map(origin => ({ origin, state: 'reachable' as const, latencyMs: 80 })),
  }
}

function makeProbes(overrides: Partial<PreflightProbes> = {}, registry: PreflightSource[] = [source()]): PreflightProbes {
  return {
    now: () => 10_000_000,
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
    network: async () => healthyNetwork(),
    ...overrides,
  }
}

function master(ids: string[] = ['antoarena'], extra: Partial<LaunchPreflightRequest> = {}): LaunchPreflightRequest {
  return { target: 'master', masterSessionSourceIds: ids, ...extra }
}

function networkIds(checks: Array<{ id: string }>): string[] {
  return checks.map(check => check.id).filter(id => id.startsWith('general.network'))
}

describe('originOfUrl / uniqueOrigins', () => {
  test('reduce cualquier dirección a su origen, sin ruta, parámetros ni fragmento', () => {
    expect(originOfUrl('https://chat.example.test/c/abc?token=SECRET#frag')).toBe('https://chat.example.test')
    expect(originOfUrl('http://127.0.0.1:3006/status')).toBe('http://127.0.0.1:3006')
  })

  test('rechaza lo que no es http/https o no es una dirección', () => {
    expect(originOfUrl('file:///C:/secreto.txt')).toBeNull()
    expect(originOfUrl('javascript:alert(1)')).toBeNull()
    expect(originOfUrl('esto no es una url')).toBeNull()
    expect(originOfUrl('')).toBeNull()
  })

  test('quita duplicados, vacíos y direcciones inválidas conservando el orden', () => {
    const result = uniqueOrigins(['https://a.test/x', undefined, 'https://a.test/y?z=1', 'nada', 'https://b.test/'] as Array<
      string | undefined
    >)
    expect(result).toEqual(['https://a.test', 'https://b.test'])
  })
})

describe('runLaunchPreflight · cuándo se mide la red', () => {
  test('destino local: no abre Chrome, así que no se mide la red', async () => {
    let calls = 0
    const probes = makeProbes({
      network: async () => {
        calls++
        return healthyNetwork()
      },
    })
    const report = await runLaunchPreflight({ target: 'local' }, probes)

    expect(calls).toBe(0)
    expect(networkIds(report.checks)).toEqual([])
  })

  test('selección de cuentas vacía: no se mide la red', async () => {
    let calls = 0
    const probes = makeProbes({
      network: async () => {
        calls++
        return healthyNetwork()
      },
    })
    const report = await runLaunchPreflight(master([]), probes)

    expect(calls).toBe(0)
    expect(networkIds(report.checks)).toEqual([])
  })

  test('relay: pide medir el origen de la plataforma indicada (con espacios recortados)', async () => {
    const queries: PreflightNetworkQuery[] = []
    const probes = makeProbes({
      platformUrl: platformId => (platformId === 'chatgpt' ? 'https://chatgpt.test/' : undefined),
      network: async query => {
        queries.push(query)
        return healthyNetwork(query.platformUrls)
      },
    })
    const report = await runLaunchPreflight({ target: 'relay', platformId: ' chatgpt ' }, probes)

    expect(queries).toHaveLength(1)
    expect(queries[0]?.platformUrls).toEqual(['https://chatgpt.test'])
    expect(networkIds(report.checks)).toContain('general.network.mcp')
  })

  test('master con varias cuentas: un solo sondeo y orígenes sin repetir', async () => {
    const registry = [
      source({ id: 'a', name: 'A', debugPort: 9401, platformId: 'arena' }),
      source({ id: 'b', name: 'B', debugPort: 9402, platformId: 'arena' }),
      source({ id: 'c', name: 'C', debugPort: 9403, platformId: 'chatgpt' }),
    ]
    const queries: PreflightNetworkQuery[] = []
    const probes = makeProbes(
      {
        platformUrl: platformId => (platformId === 'arena' ? 'https://arena.test/chat' : 'https://chatgpt.test/c/1'),
        network: async query => {
          queries.push(query)
          return healthyNetwork(query.platformUrls)
        },
      },
      registry,
    )
    const report = await runLaunchPreflight(master(['a', 'b', 'c']), probes)

    expect(queries).toHaveLength(1)
    expect(queries[0]?.platformUrls).toEqual(['https://arena.test', 'https://chatgpt.test'])
    expect(networkIds(report.checks).filter(id => id === 'general.network.platform')).toHaveLength(2)
  })

  test('si platformUrl lanza error con una cuenta, la red se mide con las demás', async () => {
    const registry = [
      source({ id: 'a', name: 'A', debugPort: 9401, platformId: 'rota' }),
      source({ id: 'b', name: 'B', debugPort: 9402, platformId: 'arena' }),
    ]
    const queries: PreflightNetworkQuery[] = []
    const probes = makeProbes(
      {
        platformUrl: platformId => {
          if (platformId === 'rota') throw new Error('mapa roto')
          return 'https://arena.test/'
        },
        network: async query => {
          queries.push(query)
          return healthyNetwork(query.platformUrls)
        },
      },
      registry,
    )
    const report = await runLaunchPreflight(master(['a', 'b']), probes)

    expect(queries[0]?.platformUrls).toEqual(['https://arena.test'])
    // El único error es el que ya existía: la cuenta con plataforma rota. La red no añade ninguno.
    const errors = report.checks.filter(check => check.level === 'error')
    expect(errors.map(check => check.id)).toEqual(['master.platform'])
    expect(errors[0]?.subject).toBe('a')
    expect(networkIds(report.checks)).toContain('general.network.mcp')
  })

  test('el sensor de red se cuelga: se corta por tiempo, queda como aviso y el resto sigue', async () => {
    const probes = makeProbes({ network: () => new Promise<PreflightNetworkState>(() => {}) })
    const report = await runLaunchPreflight(master(), probes, { probeTimeoutMs: 30 })
    const general = report.checks.find(check => check.id === 'general.network')

    expect(general?.level).toBe('warning')
    expect(report.checks.some(check => check.id === 'master.port')).toBe(true)
    expect(report.counts.error).toBe(0)
  })

  test('sin ninguna plataforma conocida: se mide igualmente el servidor MCP', async () => {
    const queries: PreflightNetworkQuery[] = []
    const probes = makeProbes({
      platformUrl: () => undefined,
      network: async query => {
        queries.push(query)
        return { mcpServer: { state: 'reachable', latencyMs: 4 }, platforms: [] }
      },
    })
    const report = await runLaunchPreflight(master(), probes)

    expect(queries[0]?.platformUrls).toEqual([])
    expect(networkIds(report.checks)).toEqual(['general.network.mcp'])
  })
})
