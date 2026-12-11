import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createMasterSessionSource,
  getMasterSessionSource,
  getOrCreateMasterSessionSource,
  listMasterSessionSources,
  removeMasterSessionSource,
  setMasterSessionExtensionVersion,
} from './MasterSessionRegistry.js'
import { freezeSAExtensionVersion } from '../SAExtensionCatalog.js'

const originalLocalAppData = process.env.LOCALAPPDATA
let temporaryDataDir: string

beforeEach(() => {
  temporaryDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'master-session-registry-'))
  process.env.LOCALAPPDATA = temporaryDataDir
})

afterEach(() => {
  if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = originalLocalAppData
  fs.rmSync(temporaryDataDir, { recursive: true, force: true })
})

describe('MasterSessionRegistry', () => {
  test('initializes the legacy Loco Verde source and creates isolated additional sources', () => {
    const initial = listMasterSessionSources()
    expect(initial).toEqual([{
      id: 'loco-verde',
      name: 'Loco Verde',
      profileDir: 'master-session',
      debugPort: 9227,
      platformId: 'chatgpt',
    }])

    const added = createMasterSessionSource('Cuenta Norte')
    expect(added).toEqual({
      id: 'cuenta-norte',
      name: 'Cuenta Norte',
      profileDir: path.join('master-sessions', 'cuenta-norte'),
      debugPort: 9400,
      platformId: 'chatgpt',
    })
    expect(fs.existsSync(path.join(temporaryDataDir, 'openMCPWEBLOCK', added.profileDir, 'Default'))).toBe(true)
    expect(listMasterSessionSources()).toHaveLength(2)
  })

  test('rejects duplicate names and resolves unknown IDs explicitly', () => {
    createMasterSessionSource('Cuenta Norte')
    expect(() => createMasterSessionSource(' cuenta   norte ')).toThrow(
      'already exists as "Cuenta Norte" (cuenta-norte). Reuse it with /mcp master-session open cuenta-norte',
    )
    expect(() => getMasterSessionSource('missing')).toThrow('Unknown Master Session source')
  })

  test('reuses a registered source for retrying preparation and rejects cross-platform reuse', () => {
    const created = getOrCreateMasterSessionSource('Claude Retry', 'claude')
    const retried = getOrCreateMasterSessionSource(' claude   retry ', 'claude')

    expect(created.created).toBe(true)
    expect(retried).toEqual({ source: created.source, created: false })
    expect(listMasterSessionSources().filter(source => source.id === created.source.id)).toHaveLength(1)
    expect(() => getOrCreateMasterSessionSource('Claude Retry', 'chatgpt'))
      .toThrow('already exists as claude (claude-retry); it cannot be reused for chatgpt')
  })

  test('removes a source from the registry and purges its Chrome profile by default', () => {
    const source = createMasterSessionSource('Cancelled Registration', 'claude')
    const profilePath = path.join(temporaryDataDir, 'openMCPWEBLOCK', source.profileDir)

    expect(removeMasterSessionSource(source.id)).toEqual(source)
    expect(listMasterSessionSources()).not.toContainEqual(source)
    expect(fs.existsSync(profilePath)).toBe(false)
    expect(() => getMasterSessionSource(source.id)).toThrow('Unknown Master Session source')
  })

  test('keeps the Chrome profile when the removal is asked not to purge it', () => {
    const source = createMasterSessionSource('Cancelled Registration', 'claude')
    const profilePath = path.join(temporaryDataDir, 'openMCPWEBLOCK', source.profileDir)

    expect(removeMasterSessionSource(source.id, { purgeProfile: false })).toEqual(source)
    expect(listMasterSessionSources()).not.toContainEqual(source)
    expect(fs.existsSync(profilePath)).toBe(true)
  })

  test('re-registering a name after a purging removal starts from a clean profile', () => {
    const previous = createMasterSessionSource('Arena Research', 'arena')
    const previousProfilePath = path.join(temporaryDataDir, 'openMCPWEBLOCK', previous.profileDir)
    const previousProfileMarker = path.join(previousProfilePath, 'Default', 'previous-profile-marker')
    fs.writeFileSync(previousProfileMarker, 'stale credentials')
    removeMasterSessionSource(previous.id)
    expect(fs.existsSync(previousProfilePath)).toBe(false)

    const next = createMasterSessionSource('Arena Research', 'arena')
    const nextProfilePath = path.join(temporaryDataDir, 'openMCPWEBLOCK', next.profileDir)

    expect(next.id).toBe(previous.id)
    expect(fs.existsSync(path.join(nextProfilePath, 'Default'))).toBe(true)
    expect(fs.existsSync(path.join(nextProfilePath, 'Default', 'previous-profile-marker'))).toBe(false)
  })

  test('re-registering a removed source name creates a fresh profile and preserves the old one when not purged', () => {
    const previous = createMasterSessionSource('Arena Research', 'arena')
    const previousProfilePath = path.join(temporaryDataDir, 'openMCPWEBLOCK', previous.profileDir)
    const previousProfileMarker = path.join(previousProfilePath, 'Default', 'previous-profile-marker')
    fs.writeFileSync(previousProfileMarker, 'preserve previous profile')
    removeMasterSessionSource(previous.id, { purgeProfile: false })

    const next = createMasterSessionSource('Arena Research', 'arena')
    const nextProfilePath = path.join(temporaryDataDir, 'openMCPWEBLOCK', next.profileDir)

    expect(next.id).not.toBe(previous.id)
    expect(next.profileDir).not.toBe(previous.profileDir)
    expect(fs.readFileSync(previousProfileMarker, 'utf8')).toBe('preserve previous profile')
    expect(fs.existsSync(path.join(nextProfilePath, 'Default'))).toBe(true)
    expect(fs.existsSync(path.join(nextProfilePath, 'Default', 'previous-profile-marker'))).toBe(false)
  })

  test('protects the default Master Session from removal', () => {
    expect(() => removeMasterSessionSource('loco-verde')).toThrow('cannot be removed')
    expect(listMasterSessionSources().map(source => source.id)).toContain('loco-verde')
  })

  test('creates platform-isolated Claude sources and defaults legacy entries to ChatGPT', () => {
    const claude = createMasterSessionSource('Claude Personal', 'claude')
    expect(claude.platformId).toBe('claude')

    const registryPath = path.join(temporaryDataDir, 'openMCPWEBLOCK', 'master-sessions.json')
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'))
    delete registry.sources[0].platformId
    fs.writeFileSync(registryPath, JSON.stringify(registry))
    expect(listMasterSessionSources()[0]?.platformId).toBe('chatgpt')
  })

  test('creates a Z.ai Master Session source without reusing another platform profile', () => {
    const source = createMasterSessionSource('Z.ai GLM 5.3', 'zai')

    expect(source).toEqual({
      id: 'z-ai-glm-5-3',
      name: 'Z.ai GLM 5.3',
      profileDir: path.join('master-sessions', 'z-ai-glm-5-3'),
      debugPort: 9400,
      platformId: 'zai',
    })
    expect(listMasterSessionSources()).toContainEqual(source)
  })

  test('creates an isolated ChatX Master Session source', () => {
    const source = createMasterSessionSource('Astra GPT', 'chatx')

    expect(source).toEqual({
      id: 'astra-gpt',
      name: 'Astra GPT',
      profileDir: path.join('master-sessions', 'astra-gpt'),
      debugPort: 9400,
      platformId: 'chatx',
    })
    expect(fs.existsSync(path.join(temporaryDataDir, 'openMCPWEBLOCK', source.profileDir, 'Default'))).toBe(true)
    expect(listMasterSessionSources()).toContainEqual(source)
  })

  test('creates an isolated Kimi Master Session source', () => {
    const source = createMasterSessionSource('Kimi Personal', 'kimi')

    expect(source).toEqual({
      id: 'kimi-personal',
      name: 'Kimi Personal',
      profileDir: path.join('master-sessions', 'kimi-personal'),
      debugPort: 9400,
      platformId: 'kimi',
    })
    expect(fs.existsSync(path.join(temporaryDataDir, 'openMCPWEBLOCK', source.profileDir, 'Default'))).toBe(true)
    expect(listMasterSessionSources()).toContainEqual(source)
  })

  test('creates an isolated Arena.ai Master Session source', () => {
    const source = createMasterSessionSource('Arena Research', 'arena')

    expect(source).toEqual({
      id: 'arena-research',
      name: 'Arena Research',
      profileDir: path.join('master-sessions', 'arena-research'),
      debugPort: 9400,
      platformId: 'arena',
    })
    expect(fs.existsSync(path.join(temporaryDataDir, 'openMCPWEBLOCK', source.profileDir, 'Default'))).toBe(true)
    expect(listMasterSessionSources()).toContainEqual(source)
  })

  test('creates an isolated Use AI Master Session source', () => {
    const source = createMasterSessionSource('Use AI Personal', 'useai')

    expect(source).toEqual({
      id: 'use-ai-personal',
      name: 'Use AI Personal',
      profileDir: path.join('master-sessions', 'use-ai-personal'),
      debugPort: 9400,
      platformId: 'useai',
    })
    expect(fs.existsSync(path.join(temporaryDataDir, 'openMCPWEBLOCK', source.profileDir, 'Default'))).toBe(true)
    expect(listMasterSessionSources()).toContainEqual(source)
  })

  test('rejects unsupported Master Session platforms', () => {
    const registryPath = path.join(temporaryDataDir, 'openMCPWEBLOCK', 'master-sessions.json')
    fs.mkdirSync(path.dirname(registryPath), { recursive: true })
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 1,
      sources: [{
        id: 'invalid',
        name: 'Invalid',
        profileDir: 'x',
        debugPort: 9400,
        platformId: 'not-a-platform',
      }],
    }))
    expect(() => listMasterSessionSources()).toThrow('invalid or duplicate source')
  })

  test('accepts every platform the registry currently supports', () => {
    const registryPath = path.join(temporaryDataDir, 'openMCPWEBLOCK', 'master-sessions.json')
    fs.mkdirSync(path.dirname(registryPath), { recursive: true })
    const platforms = ['gemini', 'qwen', 'deepseek', 'grok', 'perplexity', 'useai']
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 1,
      sources: platforms.map((platformId, index) => ({
        id: 'source-' + platformId,
        name: 'Source ' + platformId,
        profileDir: path.join('master-sessions', 'source-' + platformId),
        debugPort: 9400 + index,
        platformId,
      })),
    }))
    expect(listMasterSessionSources().map(source => source.platformId as string)).toEqual(platforms)
  })

  test('rejects malformed registry fields without assuming their runtime types', () => {
    const registryPath = path.join(temporaryDataDir, 'openMCPWEBLOCK', 'master-sessions.json')
    fs.mkdirSync(path.dirname(registryPath), { recursive: true })
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 1,
      sources: [{ id: 'invalid', name: 42, profileDir: 'x', debugPort: 9400 }],
    }))
    expect(() => listMasterSessionSources()).toThrow('invalid or duplicate source')
  })
})

describe('MasterSessionRegistry extension version pin', () => {
  const originalCatalogDir = process.env.OPENMCP_SA_CATALOG_DIR
  let catalogRoot: string
  let buildDir: string
  const registryPath = () => path.join(temporaryDataDir, 'openMCPWEBLOCK', 'master-sessions.json')

  beforeEach(() => {
    catalogRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'master-session-sa-catalog-'))
    buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'master-session-sa-build-'))
    fs.writeFileSync(
      path.join(buildDir, 'manifest.json'),
      JSON.stringify({ name: 'MCP SuperAssistant', version: '0.6.0' }),
    )
    process.env.OPENMCP_SA_CATALOG_DIR = catalogRoot
    freezeSAExtensionVersion({ id: 'stable-1', sourceDir: buildDir })
  })

  afterEach(() => {
    if (originalCatalogDir === undefined) delete process.env.OPENMCP_SA_CATALOG_DIR
    else process.env.OPENMCP_SA_CATALOG_DIR = originalCatalogDir
    fs.rmSync(catalogRoot, { recursive: true, force: true })
    fs.rmSync(buildDir, { recursive: true, force: true })
  })

  test('pins a catalog version to one source, persists it and leaves the others untouched', () => {
    createMasterSessionSource('Cuenta Norte', 'arena')

    const pinned = setMasterSessionExtensionVersion('cuenta-norte', 'stable-1')

    expect(pinned.extensionVersion).toBe('stable-1')
    expect(getMasterSessionSource('cuenta-norte').extensionVersion).toBe('stable-1')
    expect('extensionVersion' in getMasterSessionSource('loco-verde')).toBe(false)
    const saved = JSON.parse(fs.readFileSync(registryPath(), 'utf8')) as {
      sources: Array<{ id: string; extensionVersion?: string }>
    }
    expect(saved.sources.find(source => source.id === 'cuenta-norte')?.extensionVersion).toBe('stable-1')
  })

  test('clears the pin with "default", an empty value, undefined or null (historical behaviour)', () => {
    createMasterSessionSource('Cuenta Norte', 'arena')

    for (const cleared of ['default', '', '   ', undefined, null]) {
      setMasterSessionExtensionVersion('cuenta-norte', 'stable-1')
      const source = setMasterSessionExtensionVersion('cuenta-norte', cleared)
      expect('extensionVersion' in source).toBe(false)
      expect('extensionVersion' in getMasterSessionSource('cuenta-norte')).toBe(false)
    }
  })

  test('refuses unknown, malformed or unregistered targets without touching the registry file', () => {
    createMasterSessionSource('Cuenta Norte', 'arena')
    const before = fs.readFileSync(registryPath(), 'utf8')

    expect(() => setMasterSessionExtensionVersion('cuenta-norte', 'does-not-exist'))
      .toThrow('no existe o está incompleta')
    expect(() => setMasterSessionExtensionVersion('cuenta-norte', '../escape')).toThrow('no es válido')
    expect(() => setMasterSessionExtensionVersion('missing', 'stable-1'))
      .toThrow('Unknown Master Session source')

    expect(fs.readFileSync(registryPath(), 'utf8')).toBe(before)
  })

  test('reading tolerates "default" and a version that left the catalog, but rejects malformed ids', () => {
    createMasterSessionSource('Cuenta Norte', 'arena')
    const registry = JSON.parse(fs.readFileSync(registryPath(), 'utf8')) as {
      sources: Array<Record<string, unknown>>
    }
    registry.sources[0]!.extensionVersion = 'default'
    registry.sources[1]!.extensionVersion = 'removed-from-catalog'
    fs.writeFileSync(registryPath(), JSON.stringify(registry))

    const sources = listMasterSessionSources()
    expect('extensionVersion' in sources[0]!).toBe(false)
    expect(sources[1]!.extensionVersion).toBe('removed-from-catalog')

    registry.sources[1]!.extensionVersion = 'Bad Id!'
    fs.writeFileSync(registryPath(), JSON.stringify(registry))
    expect(() => listMasterSessionSources()).toThrow('invalid extensionVersion')
  })
})
