import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { WorkspaceInstanceLaunchHistoryStore } from '../webUI/WorkspaceInstanceLaunchHistoryStore.js'
import { USEAI_COMPACT_EXTENSION_MARKER } from './ChromeCDP.js'
import {
  confirmPortInUse,
  createSystemPreflightProbes,
  describeGlobalSABuild,
  describePinnedSABuild,
  describePortOwner,
  inspectProfileDirectory,
  parseNetstatOwners,
  platformPageUrl,
  probeLoopbackPort,
  resolveLocalSABuildDir,
  runSystemLaunchPreflight,
  type LoopbackPortProbe,
  type PortConflictDeps,
  type PortOwnerInfo,
} from './launchPreflightSystem.js'

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0)
const HOUR = 3_600_000

const tempDirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-system-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function writeFile(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
}

/** Una ruta de módulo falsa y lejana: así las carpetas del módulo no apuntan al repositorio real. */
function farModuleDir(): string {
  return path.join(tempDir(), 'x', 'y', 'z')
}

const PLAIN_MANIFEST = { name: 'MCP SuperAssistant', version: '1.2.3', content_scripts: [{ matches: ['*://claude.ai/*'] }] }
const ARENA_MANIFEST = { name: 'MCP SuperAssistant', version: '1.2.3', content_scripts: [{ matches: ['*://arena.ai/*'] }] }
const USEAI_MANIFEST = {
  name: 'MCP SuperAssistant',
  version: '1.2.3',
  version_name: USEAI_COMPACT_EXTENSION_MARKER,
  content_scripts: [{ matches: ['*://use.ai/*'] }],
}

describe('platformPageUrl', () => {
  test('refleja las páginas que abre el lanzamiento de cuentas Master', () => {
    expect(platformPageUrl('chatgpt')).toBe('https://chatgpt.com/')
    expect(platformPageUrl('claude')).toBe('https://claude.ai/')
    expect(platformPageUrl('zai')).toBe('https://chat.z.ai/')
    expect(platformPageUrl('chatx')).toBe('https://chatx.ai/es/gpt')
    expect(platformPageUrl('kimi')).toBe('https://www.kimi.ai/')
    expect(platformPageUrl('arena')).toBe('https://arena.ai/text/direct?model_a=max')
    expect(platformPageUrl('useai')).toBe('https://use.ai/es')
  })

  test('una plataforma sin página propia no se da por buena (el lanzamiento real la mandaría a ChatGPT)', () => {
    expect(platformPageUrl('qwen')).toBeUndefined()
    expect(platformPageUrl('no-existe')).toBeUndefined()
  })
})

describe('inspectProfileDirectory', () => {
  test('carpeta inexistente', () => {
    const missing = path.join(tempDir(), 'sin-perfil')
    expect(inspectProfileDirectory(missing)).toEqual({ path: missing, exists: false, hasSavedData: false })
  })

  test('carpeta recién creada y vacía: existe pero sin datos de uso', () => {
    const profile = path.join(tempDir(), 'perfil')
    fs.mkdirSync(path.join(profile, 'Default'), { recursive: true })
    expect(inspectProfileDirectory(profile)).toEqual({ path: profile, exists: true, hasSavedData: false })
  })

  test('con archivos de uso previo (Preferences o Cookies): tiene datos guardados', () => {
    const withPreferences = path.join(tempDir(), 'a')
    writeFile(path.join(withPreferences, 'Default', 'Preferences'), '{}')
    expect(inspectProfileDirectory(withPreferences).hasSavedData).toBe(true)

    const withCookies = path.join(tempDir(), 'b')
    writeFile(path.join(withCookies, 'Default', 'Network', 'Cookies'), 'x')
    expect(inspectProfileDirectory(withCookies).hasSavedData).toBe(true)
  })

  test('una ruta que es un archivo no cuenta como perfil', () => {
    const file = path.join(tempDir(), 'archivo.txt')
    writeFile(file, 'hola')
    expect(inspectProfileDirectory(file).exists).toBe(false)
  })
})

describe('resolveLocalSABuildDir', () => {
  test('encuentra la build junto a la carpeta del proyecto', () => {
    const cwd = tempDir()
    const dist = path.join(cwd, 'chrome-extension', 'source', 'dist')
    writeFile(path.join(dist, 'manifest.json'), PLAIN_MANIFEST)
    expect(resolveLocalSABuildDir(cwd, {}, farModuleDir())).toBe(dist)
  })

  test('encuentra la build por la ubicación del módulo aunque la carpeta de trabajo sea otra', () => {
    const root = tempDir()
    const dist = path.join(root, 'chrome-extension', 'source', 'dist')
    writeFile(path.join(dist, 'manifest.json'), PLAIN_MANIFEST)
    const moduleDir = path.join(root, 'src', 'services', 'webRelay')
    expect(resolveLocalSABuildDir(tempDir(), {}, moduleDir)).toBe(dist)
  })

  test('OPENMCP_SA_PATH gana sobre las carpetas del proyecto', () => {
    const cwd = tempDir()
    writeFile(path.join(cwd, 'chrome-extension', 'source', 'dist', 'manifest.json'), PLAIN_MANIFEST)
    const custom = path.join(tempDir(), 'mi-build')
    writeFile(path.join(custom, 'manifest.json'), PLAIN_MANIFEST)
    expect(resolveLocalSABuildDir(cwd, { OPENMCP_SA_PATH: custom }, farModuleDir())).toBe(custom)
  })

  test('una carpeta sin manifest.json no cuenta; sin nada devuelve null', () => {
    const cwd = tempDir()
    fs.mkdirSync(path.join(cwd, 'chrome-extension', 'source', 'dist'), { recursive: true })
    expect(resolveLocalSABuildDir(cwd, {}, farModuleDir())).toBeNull()
    expect(resolveLocalSABuildDir(cwd, { OPENMCP_SA_PATH: path.join(cwd, 'nada') }, farModuleDir())).toBeNull()
  })
})

describe('describeGlobalSABuild', () => {
  function projectWith(manifest: unknown, builtAt?: number): string {
    const cwd = tempDir()
    const file = path.join(cwd, 'chrome-extension', 'source', 'dist', 'manifest.json')
    writeFile(file, manifest)
    if (builtAt !== undefined) fs.utimesSync(file, new Date(builtAt), new Date(builtAt))
    return cwd
  }

  test('build válida: lista, con nombre, versión y antigüedad', () => {
    const cwd = projectWith(PLAIN_MANIFEST, NOW - 3 * HOUR)
    const state = describeGlobalSABuild('claude', cwd, NOW, {}, farModuleDir())
    expect(state.state).toBe('ready')
    expect(state.label).toContain('MCP SuperAssistant 1.2.3')
    expect(state.label).toContain('hace 3 h')
  })

  test('Arena sin su content script: no sirve, y dice cómo arreglarlo', () => {
    const state = describeGlobalSABuild('arena', projectWith(PLAIN_MANIFEST), NOW, {}, farModuleDir())
    expect(state.state).toBe('unsupported')
    expect(state.detail).toContain('Arena Direct Chat')
    expect(state.detail).toContain('base-build')
  })

  test('Arena con su content script: lista', () => {
    expect(describeGlobalSABuild('arena', projectWith(ARENA_MANIFEST), NOW, {}, farModuleDir()).state).toBe('ready')
  })

  test('Use AI exige la marca del compositor compacto', () => {
    expect(describeGlobalSABuild('useai', projectWith(PLAIN_MANIFEST), NOW, {}, farModuleDir()).state).toBe('unsupported')
    expect(describeGlobalSABuild('useai', projectWith(USEAI_MANIFEST), NOW, {}, farModuleDir()).state).toBe('ready')
  })

  test('el nombre de traducción de Chrome (__MSG_...) no se muestra tal cual', () => {
    const cwd = projectWith({ ...PLAIN_MANIFEST, name: '__MSG_extName__' })
    expect(describeGlobalSABuild('claude', cwd, NOW, {}, farModuleDir()).label).toContain('SuperAssistant 1.2.3')
  })

  test('sin build local: no se sabe (aviso), no se inventa un error', () => {
    const state = describeGlobalSABuild('claude', tempDir(), NOW, {}, farModuleDir())
    expect(state.state).toBe('unknown')
    expect(state.detail).toContain('chrome-extension/source/dist')
  })

  test('manifest ilegible: no se sabe', () => {
    const state = describeGlobalSABuild('claude', projectWith('esto no es json'), NOW, {}, farModuleDir())
    expect(state.state).toBe('unknown')
    expect(state.detail).toContain('manifest.json')
  })
})

describe('describePinnedSABuild', () => {
  function catalogWith(id: string, manifest: unknown, meta: unknown = {}): string {
    const root = tempDir()
    writeFile(path.join(root, id, 'extension', 'manifest.json'), manifest)
    writeFile(path.join(root, id, 'meta.json'), meta)
    return root
  }

  test('versión que no existe: falta, con la ruta del catálogo y sin sustituirla', () => {
    const root = tempDir()
    const state = describePinnedSABuild('estable-1', 'claude', NOW, root)
    expect(state.state).toBe('missing')
    expect(state.detail).toContain('estable-1')
    expect(state.detail).toContain(path.resolve(root))
    expect(state.detail).toContain('No se usará otra')
  })

  test('versión completa: lista, con su etiqueta y antigüedad', () => {
    const root = catalogWith('estable-1', PLAIN_MANIFEST, {
      label: 'Estable 1',
      sourceBuiltAt: new Date(NOW - 48 * HOUR).toISOString(),
    })
    const state = describePinnedSABuild('estable-1', 'claude', NOW, root)
    expect(state.state).toBe('ready')
    expect(state.label).toContain('Estable 1')
    expect(state.label).toContain('hace 2 días')
  })

  test('versión sin soporte de Arena cuando la cuenta es de Arena', () => {
    const root = catalogWith('estable-1', PLAIN_MANIFEST)
    expect(describePinnedSABuild('estable-1', 'arena', NOW, root).state).toBe('unsupported')
    expect(describePinnedSABuild('estable-1', 'claude', NOW, root).state).toBe('ready')
  })

  test('un id con formato inválido cuenta como versión que no existe', () => {
    expect(describePinnedSABuild('NO VALIDO', 'claude', NOW, tempDir()).state).toBe('missing')
  })
})

describe('probeLoopbackPort', () => {
  test('detecta un puerto ocupado y lo da por libre al soltarlo', async () => {
    const server = net.createServer()
    await new Promise<void>(resolve => server.listen({ port: 0, host: '127.0.0.1' }, resolve))
    const port = (server.address() as net.AddressInfo).port

    expect(await probeLoopbackPort(port)).toBe('in-use')

    await new Promise<void>(resolve => server.close(() => resolve()))
    expect(await probeLoopbackPort(port)).toBe('free')
  })

  test('no deja el puerto ocupado después de comprobarlo', async () => {
    const probe = net.createServer()
    await new Promise<void>(resolve => probe.listen({ port: 0, host: '127.0.0.1' }, resolve))
    const port = (probe.address() as net.AddressInfo).port
    await new Promise<void>(resolve => probe.close(() => resolve()))

    expect(await probeLoopbackPort(port)).toBe('free')

    const again = net.createServer()
    await new Promise<void>((resolve, reject) => {
      again.once('error', reject)
      again.listen({ port, host: '127.0.0.1' }, resolve)
    })
    await new Promise<void>(resolve => again.close(() => resolve()))
  })
})

describe('createSystemPreflightProbes', () => {
  test('memoria y plataforma salen del sistema y del mapa del lanzamiento', () => {
    const probes = createSystemPreflightProbes()
    expect(probes.freeMemoryBytes()).toBeGreaterThan(0)
    expect(probes.platformUrl('arena')).toBe('https://arena.ai/text/direct?model_a=max')
    expect(probes.platformUrl('nada')).toBeUndefined()
    expect(Math.abs(probes.now() - Date.now())).toBeLessThan(1_000)
  })

  test('el sensor de cuentas en lanzamiento solo existe si se le entrega uno', () => {
    expect(createSystemPreflightProbes().sourcesBeingLaunched).toBeUndefined()
    const provided = async (): Promise<string[]> => ['x']
    expect(createSystemPreflightProbes({ sourcesBeingLaunched: provided }).sourcesBeingLaunched).toBe(provided)
  })

  test('el historial llega del más reciente al más antiguo y solo con los campos necesarios', async () => {
    const store = new WorkspaceInstanceLaunchHistoryStore(path.join(tempDir(), 'historial.jsonl'))
    await store.append({ instanceId: 'master-session:x', status: 'failed', detail: 'boom', timestamp: 1_000 })
    await store.append({ instanceId: 'master-session:x', status: 'ready', detail: 'ok', timestamp: 2_000 })
    await store.append({ instanceId: 'master-session:otra', status: 'ready', detail: 'ajeno', timestamp: 3_000 })

    const events = await createSystemPreflightProbes({ historyStore: store }).launchHistory('master-session:x', 5)
    expect(events).toEqual([
      { status: 'ready', detail: 'ok', timestamp: 2_000 },
      { status: 'failed', detail: 'boom', timestamp: 1_000 },
    ])
  })

  test('la extensión de una cuenta sin versión fijada usa la build global del proyecto indicado', async () => {
    const cwd = tempDir()
    writeFile(path.join(cwd, 'chrome-extension', 'source', 'dist', 'manifest.json'), PLAIN_MANIFEST)
    const state = await createSystemPreflightProbes({ cwd }).extension({ platformId: 'claude' })
    // Con la ruta del módulo real puede ganar la build del repositorio: basta con que haya una lista.
    expect(state.state).toBe('ready')
  })

  test('Chrome: devuelve siempre una ruta y si se encontró', async () => {
    const chrome = await createSystemPreflightProbes().chrome()
    expect(typeof chrome.found).toBe('boolean')
    expect(chrome.path.length).toBeGreaterThan(0)
  })

  test('puertos reservados: rangos válidos (o ninguno)', async () => {
    const ranges = await createSystemPreflightProbes().reservedPortRanges()
    for (const range of ranges) {
      expect(range.start).toBeGreaterThanOrEqual(1)
      expect(range.end).toBeGreaterThanOrEqual(range.start)
      expect(range.end).toBeLessThanOrEqual(65_535)
    }
  })

  test('procesos de Chrome: un perfil que nadie usa devuelve lista vacía (y la consulta se hace una vez)', async () => {
    const probes = createSystemPreflightProbes()
    const profile = path.join(tempDir(), 'perfil-que-nadie-usa')
    expect(await probes.chromeProcessesUsingProfile(profile)).toEqual([])
    const started = Date.now()
    expect(await probes.chromeProcessesUsingProfile(profile)).toEqual([])
    expect(Date.now() - started).toBeLessThan(500)
  }, 20_000)
})

describe('runSystemLaunchPreflight', () => {
  test('con los sensores reales no lanza y trae las revisiones generales', async () => {
    const report = await runSystemLaunchPreflight({ target: 'profile-master' }, { cwd: tempDir() })
    const ids = report.checks.map(check => check.id)
    expect(ids).toContain('general.chrome')
    expect(ids).toContain('general.memory')
    expect(['ready', 'caution', 'blocked']).toContain(report.verdict)
  }, 20_000)

  test('una cuenta que no existe en el registro sale como error propio, sin excepción', async () => {
    const report = await runSystemLaunchPreflight(
      { target: 'master', masterSessionSourceIds: ['cuenta-que-no-existe-xyz'] },
      { cwd: tempDir() },
    )
    expect(report.checks.some(check => check.id === 'master.registered' && check.level === 'error')).toBe(true)
    expect(report.verdict).toBe('blocked')
  }, 20_000)
})

describe('parseNetstatOwners', () => {
  const output = [
    '',
    'Conexiones activas',
    '',
    '  Proto  Dirección local          Dirección remota        Estado           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1180',
    '  TCP    127.0.0.1:9429         0.0.0.0:0              LISTENING       4242',
    '  TCP    127.0.0.1:9429         127.0.0.1:50512        ESTABLISHED     4242',
    '  TCP    127.0.0.1:19429        0.0.0.0:0              LISTENING       999',
    '  TCP    127.0.0.1:50513        127.0.0.1:9429         ESTABLISHED     7',
    '  TCP    127.0.0.1:9430         127.0.0.1:50999        TIME_WAIT       0',
    '  TCP    [::1]:9431             [::]:0                 LISTENING       55',
  ].join('\r\n')

  test('devuelve solo las conexiones cuyo puerto LOCAL es el pedido', () => {
    expect(parseNetstatOwners(output, 9429)).toEqual([
      { state: 'LISTENING', pid: 4242 },
      { state: 'ESTABLISHED', pid: 4242 },
    ])
  })

  test('lee los restos de conexiones cerradas (PID 0) y las direcciones IPv6', () => {
    expect(parseNetstatOwners(output, 9430)).toEqual([{ state: 'TIME_WAIT', pid: 0 }])
    expect(parseNetstatOwners(output, 9431)).toEqual([{ state: 'LISTENING', pid: 55 }])
  })

  test('sin coincidencias o con texto vacío devuelve una lista vacía', () => {
    expect(parseNetstatOwners(output, 9999)).toEqual([])
    expect(parseNetstatOwners('', 9429)).toEqual([])
  })
})

describe('describePortOwner', () => {
  const netstat = (lines: string[]) => async (): Promise<string> => lines.join('\n')
  const named = async (pid: number): Promise<string | undefined> => (pid === 4242 ? 'chrome.exe' : undefined)

  test('un programa concreto con el puerto: firme, con su PID y su nombre', async () => {
    const info = await describePortOwner(
      9429,
      netstat(['  TCP    127.0.0.1:9429         0.0.0.0:0              LISTENING       4242']),
      named,
    )
    expect(info).toEqual({ text: 'LISTENING, PID 4242 (chrome.exe)', firm: true })
  })

  test('solo restos de una conexión cerrada (PID 0): no es firme', async () => {
    const info = await describePortOwner(
      9430,
      netstat(['  TCP    127.0.0.1:9430         127.0.0.1:50999        TIME_WAIT       0']),
      named,
    )
    expect(info?.firm).toBe(false)
    expect(info?.text).toContain('TIME_WAIT')
  })

  test('nadie lo tiene, o netstat falla: no se sabe (undefined) y no lanza', async () => {
    expect(await describePortOwner(9429, netstat([]), named)).toBeUndefined()
    const broken = async (): Promise<string> => {
      throw new Error('netstat no responde')
    }
    expect(await describePortOwner(9429, broken, named)).toBeUndefined()
  })
})

describe('confirmPortInUse', () => {
  /** Sondeos inventados: devuelve los resultados en orden y repite el último si se piden más. */
  function fakeDeps(results: LoopbackPortProbe[], owner?: PortOwnerInfo | 'falla') {
    const calls = { probes: 0, owners: 0, waits: [] as number[] }
    const deps: PortConflictDeps = {
      probe: async () => {
        const result = results[Math.min(calls.probes, results.length - 1)] as LoopbackPortProbe
        calls.probes += 1
        return result
      },
      describeOwner: async () => {
        calls.owners += 1
        if (owner === 'falla') throw new Error('no se pudo')
        return owner
      },
      wait: async ms => {
        calls.waits.push(ms)
      },
    }
    return { deps, calls }
  }

  test('libre a la primera: no espera ni pregunta quién lo tiene', async () => {
    const { deps, calls } = fakeDeps(['free'])
    expect(await confirmPortInUse(9429, deps)).toEqual({ inUse: false, firm: false })
    expect(calls).toEqual({ probes: 1, owners: 0, waits: [] })
  })

  test('ocupado solo un instante: la segunda comprobación lo da por libre', async () => {
    const { deps, calls } = fakeDeps(['in-use', 'free'])
    expect(await confirmPortInUse(9429, deps, 50)).toEqual({ inUse: false, firm: false })
    expect(calls).toEqual({ probes: 2, owners: 0, waits: [50] })
  })

  test('ocupado dos veces con un programa concreto: en uso y firme, con su descripción', async () => {
    const { deps } = fakeDeps(['in-use', 'in-use'], { text: 'LISTENING, PID 4242 (chrome.exe)', firm: true })
    expect(await confirmPortInUse(9429, deps)).toEqual({ inUse: true, owner: 'LISTENING, PID 4242 (chrome.exe)', firm: true })
  })

  test('ocupado dos veces pero solo con restos de conexiones: en uso, no firme', async () => {
    const leftovers = 'TIME_WAIT (resto de una conexión que ya se cerró)'
    const { deps } = fakeDeps(['in-use', 'in-use'], { text: leftovers, firm: false })
    expect(await confirmPortInUse(9429, deps)).toEqual({ inUse: true, owner: leftovers, firm: false })
  })

  test('ocupado dos veces sin poder saber quién (o preguntarlo falla): en uso, no firme, sin lanzar', async () => {
    expect(await confirmPortInUse(9429, fakeDeps(['in-use', 'in-use'], undefined).deps)).toEqual({ inUse: true, firm: false })
    expect(await confirmPortInUse(9429, fakeDeps(['in-use', 'in-use'], 'falla').deps)).toEqual({ inUse: true, firm: false })
  })

  test('una comprobación inconclusiva (unknown) no se toma por ocupado', async () => {
    expect(await confirmPortInUse(9429, fakeDeps(['unknown']).deps)).toEqual({ inUse: false, firm: false })
  })
})
