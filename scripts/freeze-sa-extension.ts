/**
 * Freeze a build of the SuperAssistant extension into the version catalog (autodiagnosticos p10).
 *
 * Why this exists: the per-instance version selector in the launch dialog only offers versions that
 * live in the catalog (<repo>/.openmcp/extensions/<id>/, see SAExtensionCatalog.ts). Nothing in
 * production called freezeSAExtensionVersion(), so until now the selector could only offer
 * "Predeterminada". This command is the missing way to create a version.
 *
 * Usage (paths are resolved from the repo root, so the current directory does not matter):
 *   bun run scripts/freeze-sa-extension.ts --list
 *   bun run scripts/freeze-sa-extension.ts --id estable-2026-11-28 --dry-run
 *   bun run scripts/freeze-sa-extension.ts --id estable-2026-11-28 --label "Estable" --description "..."
 *
 * Safety: it only COPIES. It never moves, deletes or edits the source build, and it refuses to
 * overwrite an existing version (frozen versions are immutable). The server reads the catalog on
 * every request, so a freshly frozen version shows up without restarting anything.
 * Do not freeze while the extension is being built (the source folder would be half written).
 *
 * Console messages are plain ASCII on purpose: the Windows console mangles accents.
 */

import fs from 'fs'
import path from 'path'
import {
  freezeSAExtensionVersion,
  isValidSAVersionId,
  listSAExtensionVersions,
} from '../src/services/webRelay/SAExtensionCatalog.js'

export interface FreezeCliContext {
  /** Repo root: where chrome-extension/ and .openmcp/ live. */
  repoRoot: string
  env: Record<string, string | undefined>
  log: (line: string) => void
}

export interface ParsedArgs {
  help: boolean
  list: boolean
  dryRun: boolean
  id?: string
  source?: string
  label?: string
  description?: string
  errors: string[]
}

export const USAGE = [
  'Congela una build de la extension SuperAssistant como version del catalogo',
  '(la que aparece en la lista desplegable de cada sesion Master).',
  '',
  'Uso:',
  '  bun run scripts/freeze-sa-extension.ts --list',
  '  bun run scripts/freeze-sa-extension.ts --id <id> [--source <carpeta>] [--label <texto>] [--description <texto>] [--dry-run]',
  '',
  '  --list              muestra las versiones ya congeladas',
  '  --id <id>           nombre corto: minusculas, numeros, "." "_" "-" (p. ej. estable-2026-11-28)',
  '  --source <carpeta>  carpeta de la build (con manifest.json). Por defecto, la que cargan hoy las instancias',
  '  --label <texto>     nombre legible para la lista desplegable',
  '  --description <t>   nota libre, para acordarte de que es',
  '  --dry-run           solo muestra lo que haria; no copia nada',
  '',
  'Solo COPIA: no mueve, borra ni modifica la build original, y no sobrescribe versiones existentes.',
  'El servidor lee el catalogo en cada consulta: no hace falta reiniciarlo.',
  'No congeles mientras se esta compilando la extension.',
].join('\n')

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { help: false, list: false, dryRun: false, errors: [] }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? ''
    if (!token.startsWith('--')) {
      parsed.errors.push(`Argumento no reconocido: "${token}"`)
      continue
    }
    const eq = token.indexOf('=')
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq)

    if (name === 'help') {
      parsed.help = true
    } else if (name === 'list') {
      parsed.list = true
    } else if (name === 'dry-run') {
      parsed.dryRun = true
    } else if (name === 'id' || name === 'source' || name === 'label' || name === 'description') {
      let value: string | undefined
      if (eq !== -1) value = token.slice(eq + 1)
      else if (!(argv[i + 1] ?? '--').startsWith('--')) value = argv[++i]
      if (!value) {
        parsed.errors.push(`Falta el valor de --${name}`)
        continue
      }
      if (name === 'id') parsed.id = value
      else if (name === 'source') parsed.source = value
      else if (name === 'label') parsed.label = value
      else parsed.description = value
    } else {
      parsed.errors.push(`Opcion desconocida: --${name}`)
    }
  }
  return parsed
}

/** Same default as the server (SAExtensionCatalog.getSAExtensionCatalogRoot, whose cwd is the repo root). */
function resolveCatalogRoot(ctx: FreezeCliContext): string {
  const override = ctx.env.OPENMCP_SA_CATALOG_DIR?.trim()
  return path.resolve(override || path.join(ctx.repoRoot, '.openmcp', 'extensions'))
}

/** Same order the app uses to pick the build that instances load by default (ChromeCDP.findSASourcePath, local part). */
function resolveDefaultSource(ctx: FreezeCliContext): string | null {
  const candidates = [
    ctx.env.OPENMCP_SA_PATH?.trim() || '',
    path.join(ctx.repoRoot, 'chrome-extension', 'source', 'dist'),
    path.join(ctx.repoRoot, 'chrome-extension', 'dist'),
  ].filter(Boolean)
  return candidates.find(candidate => fs.existsSync(path.join(candidate, 'manifest.json'))) ?? null
}

function isSameOrInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function readManifestSummary(dir: string): { name?: string; version?: string } {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    if (!parsed || typeof parsed !== 'object') return {}
    const manifest = parsed as { name?: unknown; version?: unknown }
    return {
      name: typeof manifest.name === 'string' ? manifest.name : undefined,
      version: typeof manifest.version === 'string' ? manifest.version : undefined,
    }
  } catch {
    return {}
  }
}

function measureBuild(dir: string): { files: number; bytes: number } {
  let files = 0
  let bytes = 0
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        files++
        bytes += fs.statSync(full).size
      }
    }
  }
  walk(dir)
  return { files, bytes }
}

function formatLocal(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Returns the process exit code: 0 ok, 1 refused or failed, 2 wrong usage. */
export function runFreezeCli(argv: string[], ctx: FreezeCliContext): number {
  const { log } = ctx
  const args = parseArgs(argv)

  if (args.errors.length > 0) {
    for (const error of args.errors) log(`Error: ${error}`)
    log('')
    log(USAGE)
    return 2
  }
  if (args.help) {
    log(USAGE)
    return 0
  }

  const root = resolveCatalogRoot(ctx)

  if (args.list) {
    log(`Catalogo: ${root}`)
    const versions = listSAExtensionVersions(root)
    if (versions.length === 0) {
      log('No hay versiones congeladas todavia.')
      return 0
    }
    for (const version of versions) {
      log(
        `- ${version.id} | ${version.label} | ${version.manifestName ?? '?'} ${version.manifestVersion ?? ''} | ` +
        `congelada ${version.frozenAt ?? '?'} | Arena: ${version.supportsArena ? 'si' : 'no'} | ID en Chrome: ${version.extensionId}`,
      )
    }
    return 0
  }

  if (!args.id) {
    log('Error: falta --id (nombre corto de la version, p. ej. estable-2026-11-28).')
    log('')
    log(USAGE)
    return 2
  }
  if (!isValidSAVersionId(args.id)) {
    log(`Error: el id "${args.id}" no es valido. Usa minusculas, numeros, ".", "_" o "-" (max. 64) y no uses "default".`)
    return 1
  }

  const sourceDir = args.source ? path.resolve(args.source) : resolveDefaultSource(ctx)
  if (!sourceDir) {
    log('Error: no encontre ninguna build de la extension (con manifest.json). Indica la carpeta con --source.')
    return 1
  }
  if (!fs.existsSync(path.join(sourceDir, 'manifest.json'))) {
    log(`Error: no hay manifest.json en "${sourceDir}": no es una build de extension.`)
    return 1
  }
  if (isSameOrInside(root, sourceDir) || isSameOrInside(sourceDir, root)) {
    log('Error: la carpeta de origen y el catalogo no pueden contenerse entre si.')
    return 1
  }

  const destination = path.join(root, args.id)
  if (fs.existsSync(destination)) {
    log(`Error: la version "${args.id}" ya existe en ${root}. Las versiones congeladas son inmutables: elige otro id.`)
    return 1
  }

  const manifest = readManifestSummary(sourceDir)
  const { files, bytes } = measureBuild(sourceDir)
  const builtAt = fs.statSync(path.join(sourceDir, 'manifest.json')).mtime
  log(`Origen:    ${sourceDir}${args.source ? '' : '  (la build que cargan las instancias por defecto)'}`)
  log(
    `Contenido: ${manifest.name ?? '?'} ${manifest.version ?? ''} | build del ${formatLocal(builtAt)} | ` +
    `${files} archivos | ${(bytes / 1048576).toFixed(1)} MB`,
  )
  log(`Destino:   ${path.join(destination, 'extension')}`)

  if (args.dryRun) {
    log('MODO ENSAYO (--dry-run): no se copio nada.')
    return 0
  }

  try {
    const frozen = freezeSAExtensionVersion({
      id: args.id,
      sourceDir,
      root,
      label: args.label,
      description: args.description,
    })
    log(`Version congelada: ${frozen.id}`)
    log(`  Etiqueta:      ${frozen.label}`)
    log(`  Copia:         ${frozen.dir}`)
    log(`  ID en Chrome:  ${frozen.extensionId}`)
    log(`  Soporta Arena: ${frozen.supportsArena ? 'si' : 'no'}`)
    log('Ya aparece en la lista desplegable al abrir de nuevo el dialogo de lanzamiento. No hace falta reiniciar el servidor.')
    return 0
  } catch (error) {
    log(`Error: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (import.meta.main) {
  process.exitCode = runFreezeCli(process.argv.slice(2), {
    repoRoot: path.resolve(import.meta.dir, '..'),
    env: process.env,
    log: line => console.log(line),
  })
}
