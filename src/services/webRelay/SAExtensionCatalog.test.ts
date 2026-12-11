import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SA_VERSION_DEFAULT,
  computeExtensionIdFromManifestKey,
  computeUnpackedExtensionId,
  freezeSAExtensionVersion,
  getSAExtensionCatalogRoot,
  getSAExtensionVersion,
  isValidSAVersionId,
  listSAExtensionVersions,
  manifestSupportsArenaDirectChat,
  resolveSAExtensionVersion,
} from './SAExtensionCatalog.js'

let tmp: string
let root: string

function makeBuild(name: string, manifest: Record<string, unknown> = { name: 'MCP SuperAssistant', version: '0.6.0' }): string {
  const dir = path.join(tmp, name)
  fs.mkdirSync(path.join(dir, 'content'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
  fs.writeFileSync(path.join(dir, 'content', 'index.iife.js'), `// build ${name}\n`)
  return dir
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-catalog-'))
  root = path.join(tmp, 'catalog')
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('computeUnpackedExtensionId', () => {
  test('reproduces the IDs real Chrome assigned to the two repo builds (observed in 40 profiles)', () => {
    expect(computeUnpackedExtensionId('C:\\Users\\elias\\Gits\\openMCPWEBLOCK\\chrome-extension\\source\\dist'))
      .toBe('aklgcdphknfhpmhdplmkgmjemojchcea')
    expect(computeUnpackedExtensionId('C:\\Users\\elias\\Gits\\openMCPWEBLOCK\\chrome-extension\\dist'))
      .toBe('pgdkkcelhdkaacmnchicmppdjedbffgn')
  })

  test('always yields 32 letters in a..p and differs per path', () => {
    const a = computeUnpackedExtensionId('C:\\x\\a')
    const b = computeUnpackedExtensionId('C:\\x\\b')
    expect(a).toMatch(/^[a-p]{32}$/)
    expect(a).not.toBe(b)
  })
})

// Public key of the Web Store build of MCP SuperAssistant, copied from an installed manifest.json
// (Chrome\User Data\Default\Extensions\kngiafgk...\0.7.3_0). A public key is not a secret.
const WEB_STORE_SA_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQFJoxWdnom/q4IYI0LCEpVzbIecaOIMBbIk0jY46ne6YAxjyT0CTEaKl2hT9uqimIgmjfN3CkuiTYUmYgrGLODXr72AQpWgThW6LFNDmqIWX8xuQ7ru1HaTSgCFz+cbncQfEmZa7idFshBz7QxSBOnr23QEoay3lqD5PI2w3PAF3uCLfaJYAS4ji40Rigr9hhpnRvG05aITK9J+D/i1RX8tiAzWd7FcGXH4PsYz5UBTa/ztkwVzXhUBopNN+bhmwXhpjxXIgvM6yW6hjuXU6DAgQJ0cNSVTnUCwMdRGFjYYf5NKSXuWpsYAtDYDTRO7Q6zRX53qZfOXDkj3i5NNkwIDAQAB'

describe('computeExtensionIdFromManifestKey', () => {
  test('reproduces the real Web Store ID from the key of the installed manifest (observed in 2 profiles)', () => {
    expect(computeExtensionIdFromManifestKey(WEB_STORE_SA_KEY)).toBe('kngiafgkdnlkgmefdafaibkibegkcaef')
  })

  test('a frozen build whose manifest carries a key reports the key-derived ID, not the path-derived one', () => {
    const frozen = freezeSAExtensionVersion({
      id: 'keyed',
      sourceDir: makeBuild('keyed', { name: 'MCP SuperAssistant', version: '0.6.0', key: WEB_STORE_SA_KEY }),
      root,
    })
    expect(frozen.extensionId).toBe('kngiafgkdnlkgmefdafaibkibegkcaef')
    expect(frozen.extensionId).not.toBe(computeUnpackedExtensionId(frozen.dir))
  })
})

describe('isValidSAVersionId', () => {
  test('accepts safe ids and rejects reserved, unsafe or malformed ones', () => {
    for (const ok of ['legacy-2026-11-26', 'a', 'v1.2_x', 'source-2026-11-28-0133']) {
      expect(isValidSAVersionId(ok)).toBe(true)
    }
    for (const bad of [SA_VERSION_DEFAULT, '', 'UPPER', '../x', 'a/b', 'a\\b', '-a', 'a-', ' a', 'x'.repeat(65), 7, null, undefined]) {
      expect(isValidSAVersionId(bad)).toBe(false)
    }
  })
})

describe('freezeSAExtensionVersion', () => {
  test('copies the build byte-for-byte into <root>/<id>/extension and leaves the source untouched', () => {
    const source = makeBuild('legacy-dist')
    const before = fs.readFileSync(path.join(source, 'content', 'index.iife.js'), 'utf8')

    const frozen = freezeSAExtensionVersion({
      id: 'legacy-2026-11-26',
      sourceDir: source,
      label: 'Legado 26-nov',
      description: 'sin watchdog',
      root,
      now: new Date('2026-11-29T10:00:00.000Z'),
    })

    expect(frozen.dir).toBe(path.join(root, 'legacy-2026-11-26', 'extension'))
    expect(fs.readFileSync(path.join(frozen.dir, 'content', 'index.iife.js'), 'utf8')).toBe(before)
    expect(fs.readFileSync(path.join(frozen.dir, 'manifest.json'), 'utf8'))
      .toBe(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8'))
    expect(frozen.label).toBe('Legado 26-nov')
    expect(frozen.description).toBe('sin watchdog')
    expect(frozen.frozenAt).toBe('2026-11-29T10:00:00.000Z')
    expect(frozen.sourcePath).toBe(source)
    expect(frozen.sourceBuiltAt).toBeTruthy()
    expect(frozen.manifestName).toBe('MCP SuperAssistant')
    expect(frozen.manifestVersion).toBe('0.6.0')
    expect(frozen.extensionId).toBe(computeUnpackedExtensionId(frozen.dir))
    expect(fs.existsSync(path.join(source, 'manifest.json'))).toBe(true)
  })

  test('versions are immutable: a second freeze with the same id is refused and changes nothing', () => {
    const first = makeBuild('first')
    const second = makeBuild('second')
    freezeSAExtensionVersion({ id: 'stable', sourceDir: first, root })
    expect(() => freezeSAExtensionVersion({ id: 'stable', sourceDir: second, root })).toThrow('ya existe')
    expect(fs.readFileSync(path.join(root, 'stable', 'extension', 'content', 'index.iife.js'), 'utf8'))
      .toBe('// build first\n')
  })

  test('rejects invalid ids, the reserved id and sources that are not extension builds', () => {
    const source = makeBuild('ok')
    expect(() => freezeSAExtensionVersion({ id: 'default', sourceDir: source, root })).toThrow('no es válido')
    expect(() => freezeSAExtensionVersion({ id: '../evil', sourceDir: source, root })).toThrow('no es válido')
    const empty = path.join(tmp, 'empty')
    fs.mkdirSync(empty)
    expect(() => freezeSAExtensionVersion({ id: 'nothing', sourceDir: empty, root })).toThrow('manifest.json')
    expect(listSAExtensionVersions(root)).toEqual([])
  })

  test('cleans up its staging folder when the copy fails (invalid manifest) and lists nothing', () => {
    const source = makeBuild('broken')
    fs.writeFileSync(path.join(source, 'manifest.json'), '{ not json')
    expect(() => freezeSAExtensionVersion({ id: 'broken', sourceDir: source, root })).toThrow('JSON válido')
    expect(fs.readdirSync(root)).toEqual([])
  })
})

describe('listing and resolving', () => {
  test('lists newest first, ignores staging and incomplete folders', () => {
    freezeSAExtensionVersion({ id: 'older', sourceDir: makeBuild('a'), root, now: new Date('2026-11-26T00:00:00Z') })
    freezeSAExtensionVersion({ id: 'newer', sourceDir: makeBuild('b'), root, now: new Date('2026-11-28T00:00:00Z') })
    fs.mkdirSync(path.join(root, '.staging-x-1-1'), { recursive: true })
    fs.mkdirSync(path.join(root, 'incomplete', 'extension'), { recursive: true })
    expect(listSAExtensionVersions(root).map(version => version.id)).toEqual(['newer', 'older'])
    expect(getSAExtensionVersion('incomplete', root)).toBeNull()
    expect(getSAExtensionVersion('default', root)).toBeNull()
  })

  test('resolve returns the version, and an unknown id is an explicit error that lists what exists', () => {
    freezeSAExtensionVersion({ id: 'stable', sourceDir: makeBuild('a'), root })
    expect(resolveSAExtensionVersion('stable', root).id).toBe('stable')
    expect(() => resolveSAExtensionVersion('missing', root)).toThrow('Disponibles: stable')
    expect(() => resolveSAExtensionVersion('missing', root)).toThrow('No se usará otra versión')
    expect(() => resolveSAExtensionVersion('Bad Id', root)).toThrow('no es válido')
  })

  test('reports whether a version supports Arena from its manifest', () => {
    freezeSAExtensionVersion({
      id: 'with-arena',
      sourceDir: makeBuild('arena', {
        name: 'MCP SuperAssistant',
        version: '0.6.0',
        content_scripts: [{ matches: ['*://arena.ai/text/direct*', '*://arena.ai/c/*'] }],
      }),
      root,
    })
    freezeSAExtensionVersion({ id: 'no-arena', sourceDir: makeBuild('plain'), root })
    expect(resolveSAExtensionVersion('with-arena', root).supportsArena).toBe(true)
    expect(resolveSAExtensionVersion('no-arena', root).supportsArena).toBe(false)
  })
})

describe('manifestSupportsArenaDirectChat (mirror of ChromeCDP.hasArenaDirectChatContentScript)', () => {
  test('needs both direct chat and conversation coverage; a wildcard covers both', () => {
    expect(manifestSupportsArenaDirectChat(null)).toBe(false)
    expect(manifestSupportsArenaDirectChat({})).toBe(false)
    expect(manifestSupportsArenaDirectChat({ content_scripts: [{ matches: ['*://arena.ai/text/direct*'] }] })).toBe(false)
    expect(manifestSupportsArenaDirectChat({ content_scripts: [{ matches: ['*://arena.ai/c/*'] }] })).toBe(false)
    expect(manifestSupportsArenaDirectChat({
      content_scripts: [{ matches: ['*://arena.ai/text/direct*', '*://arena.ai/c/*'] }],
    })).toBe(true)
    expect(manifestSupportsArenaDirectChat({ content_scripts: [{ matches: ['*://arena.ai/*'] }] })).toBe(true)
  })
})

describe('getSAExtensionCatalogRoot', () => {
  test('defaults under .openmcp/extensions and honours OPENMCP_SA_CATALOG_DIR', () => {
    const previous = process.env.OPENMCP_SA_CATALOG_DIR
    try {
      delete process.env.OPENMCP_SA_CATALOG_DIR
      expect(getSAExtensionCatalogRoot()).toBe(path.join(process.cwd(), '.openmcp', 'extensions'))
      process.env.OPENMCP_SA_CATALOG_DIR = root
      expect(getSAExtensionCatalogRoot()).toBe(path.resolve(root))
    } finally {
      if (previous === undefined) delete process.env.OPENMCP_SA_CATALOG_DIR
      else process.env.OPENMCP_SA_CATALOG_DIR = previous
    }
  })
})
