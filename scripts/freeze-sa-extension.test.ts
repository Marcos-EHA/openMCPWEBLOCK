import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { listSAExtensionVersions } from '../src/services/webRelay/SAExtensionCatalog.js'
import { parseArgs, runFreezeCli } from './freeze-sa-extension.js'

// Every test works inside a throwaway folder and points the catalog there through
// OPENMCP_SA_CATALOG_DIR, so nothing here can touch the real .openmcp/extensions.

let tmp = ''
let repoRoot = ''
let catalogRoot = ''
let lines: string[] = []

function writeBuild(dir: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
}

function run(argv: string[], env: Record<string, string | undefined> = {}): number {
  lines = []
  return runFreezeCli(argv, {
    repoRoot,
    env: { OPENMCP_SA_CATALOG_DIR: catalogRoot, ...env },
    log: line => lines.push(line),
  })
}

const output = (): string => lines.join('\n')

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-sa-'))
  repoRoot = path.join(tmp, 'repo')
  catalogRoot = path.join(tmp, 'catalog')
  writeBuild(
    path.join(repoRoot, 'chrome-extension', 'source', 'dist'),
    { name: 'MCP SuperAssistant', version: '0.6.0' },
    { 'content/index.iife.js': 'console.log(1)', 'icon.png': 'png' },
  )
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('parseArgs', () => {
  test('reads values in both forms and the boolean flags', () => {
    const parsed = parseArgs(['--id', 'estable-1', '--label=Mi etiqueta', '--dry-run', '--list'])
    expect(parsed).toMatchObject({
      id: 'estable-1',
      label: 'Mi etiqueta',
      dryRun: true,
      list: true,
      help: false,
      errors: [],
    })
  })

  test('reports a missing value, an unknown option and a stray argument', () => {
    const parsed = parseArgs(['--id', '--dry-run', '--nope', 'suelto'])
    expect(parsed.errors).toHaveLength(3)
    expect(parsed.dryRun).toBe(true)
    expect(parsed.id).toBeUndefined()
  })
})

describe('runFreezeCli', () => {
  test('--list on a catalog that does not exist yet says so and creates nothing', () => {
    expect(run(['--list'])).toBe(0)
    expect(output()).toContain('No hay versiones congeladas')
    expect(fs.existsSync(catalogRoot)).toBe(false)
  })

  test('--dry-run reports the plan and writes nothing', () => {
    expect(run(['--id', 'estable-test', '--dry-run'])).toBe(0)
    expect(output()).toContain('MODO ENSAYO')
    expect(output()).toContain(path.join(repoRoot, 'chrome-extension', 'source', 'dist'))
    expect(output()).toContain('3 archivos')
    expect(fs.existsSync(catalogRoot)).toBe(false)
  })

  test('freezes a byte-identical copy that the catalog can list and leaves the source untouched', () => {
    const source = path.join(repoRoot, 'chrome-extension', 'source', 'dist')
    expect(run(['--id', 'estable-test', '--label', 'Estable de prueba', '--description', 'nota'])).toBe(0)

    const version = listSAExtensionVersions(catalogRoot)[0]!
    expect(version).toMatchObject({
      id: 'estable-test',
      label: 'Estable de prueba',
      description: 'nota',
      manifestName: 'MCP SuperAssistant',
      manifestVersion: '0.6.0',
    })
    for (const relative of ['manifest.json', path.join('content', 'index.iife.js'), 'icon.png']) {
      expect(fs.readFileSync(path.join(version.dir, relative), 'utf8'))
        .toBe(fs.readFileSync(path.join(source, relative), 'utf8'))
    }
    expect(fs.existsSync(path.join(source, 'manifest.json'))).toBe(true)
    expect(output()).toContain('Version congelada: estable-test')
  })

  test('never overwrites an existing version', () => {
    expect(run(['--id', 'estable-test'])).toBe(0)
    fs.writeFileSync(path.join(repoRoot, 'chrome-extension', 'source', 'dist', 'icon.png'), 'CAMBIADO')

    expect(run(['--id', 'estable-test'])).toBe(1)
    expect(output()).toContain('ya existe')
    const version = listSAExtensionVersions(catalogRoot)[0]!
    expect(fs.readFileSync(path.join(version.dir, 'icon.png'), 'utf8')).toBe('png')
  })

  test('rejects reserved or malformed ids before touching the disk', () => {
    for (const id of ['default', '../evil', 'Bad Id']) {
      expect(run(['--id', id])).toBe(1)
      expect(output()).toContain('no es valido')
    }
    expect(fs.existsSync(catalogRoot)).toBe(false)
  })

  test('asks for --id when freezing without one', () => {
    expect(run([])).toBe(2)
    expect(output()).toContain('falta --id')
  })

  test('refuses a --source without manifest.json and creates nothing', () => {
    const empty = path.join(tmp, 'vacia')
    fs.mkdirSync(empty)
    expect(run(['--id', 'x1', '--source', empty])).toBe(1)
    expect(output()).toContain('manifest.json')
    expect(fs.existsSync(catalogRoot)).toBe(false)
  })

  test('default source follows the app order: OPENMCP_SA_PATH, then source/dist, then legacy dist', () => {
    const sourceDist = path.join(repoRoot, 'chrome-extension', 'source', 'dist')
    const custom = path.join(tmp, 'custom')
    writeBuild(path.join(repoRoot, 'chrome-extension', 'dist'), { name: 'Legacy', version: '0.5.0' })
    writeBuild(custom, { name: 'Custom', version: '9.9.9' })

    expect(run(['--id', 'a1', '--dry-run'], { OPENMCP_SA_PATH: custom })).toBe(0)
    expect(output()).toContain('Custom 9.9.9')

    expect(run(['--id', 'a1', '--dry-run'])).toBe(0)
    expect(output()).toContain('MCP SuperAssistant 0.6.0')

    fs.rmSync(path.join(sourceDist, 'manifest.json'))
    expect(run(['--id', 'a1', '--dry-run'])).toBe(0)
    expect(output()).toContain('Legacy 0.5.0')
  })

  test('refuses a source that overlaps the catalog', () => {
    writeBuild(catalogRoot, { name: 'Dentro del catalogo', version: '1.0.0' })
    expect(run(['--id', 'x1', '--source', catalogRoot])).toBe(1)
    expect(output()).toContain('no pueden contenerse')
  })
})
