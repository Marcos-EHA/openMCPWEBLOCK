/**
 * SAExtensionCatalog — frozen, per-instance-selectable builds of the SuperAssistant extension.
 *
 * Why this exists (autodiagnosticos p10): every instance used to load the same LIVE folder
 * (chrome-extension/source/dist). `pnpm build` wipes and rewrites that folder (`rimraf dist`),
 * so one faulty extension change degraded every instance at once, with no way to keep a known-good
 * build running while another instance tested the new one.
 *
 * Layout: each version is an immutable COPY at `<root>/<id>/extension/` (byte-identical to the
 * source build) with its metadata beside it in `<root>/<id>/meta.json`. The root defaults to
 * `<cwd>/.openmcp/extensions` (override with OPENMCP_SA_CATALOG_DIR).
 *
 * Selection model: an instance either keeps the historical behaviour (`default`, resolved by
 * prepareSAExtension() in ChromeCDP) or pins a catalog id. A pinned id that cannot be resolved is an
 * error — never a silent fallback to another build, which would hide exactly the thing the user
 * pinned the version to control.
 *
 * Chrome assigns an unpacked extension WITHOUT a `key` in its manifest an ID derived only from its
 * absolute path: SHA-256 of the path as UTF-16LE, first 16 bytes, each nibble mapped to a..p.
 * Verified against real Chrome IDs (scratch/ext_id_from_path.cjs). With a `key` the ID comes from the
 * key instead (same hash over the base64-decoded key; verified against the Web Store build, whose
 * installed manifest carries one: scratch/ext_id_from_key.cjs). That makes "which build does this
 * instance run?" answerable by comparing IDs. No dependency on ChromeCDP on purpose (ChromeCDP
 * imports this module).
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

/** Reserved selection: keep the historical behaviour (whatever prepareSAExtension() resolves). */
export const SA_VERSION_DEFAULT = 'default'

const VERSION_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/
const EXTENSION_SUBDIR = 'extension'
const META_FILE = 'meta.json'

export interface SAExtensionVersion {
  id: string
  label: string
  description: string
  /** Folder handed to Extensions.loadUnpacked (contains manifest.json). */
  dir: string
  /** ID Chrome will assign to this folder (from the manifest `key` if any, else path-derived; see header). */
  extensionId: string
  frozenAt?: string
  sourcePath?: string
  /** mtime of the source manifest.json when it was frozen — i.e. when that build was produced. */
  sourceBuiltAt?: string
  manifestName?: string
  manifestVersion?: string
  supportsArena: boolean
}

export interface FreezeSAExtensionOptions {
  id: string
  sourceDir: string
  label?: string
  description?: string
  root?: string
  now?: Date
}

export function isValidSAVersionId(value: unknown): value is string {
  return typeof value === 'string' && value !== SA_VERSION_DEFAULT && VERSION_ID_PATTERN.test(value)
}

/** Chromium GenerateId(): SHA-256 of the bytes, first 16 bytes, each nibble mapped to a..p. */
function extensionIdFromBytes(bytes: Buffer): string {
  const digest = crypto.createHash('sha256').update(bytes).digest()
  let id = ''
  for (const byte of digest.subarray(0, 16)) {
    id += String.fromCharCode(97 + (byte >> 4)) + String.fromCharCode(97 + (byte & 15))
  }
  return id
}

/** Pure: ID Chrome assigns to an unpacked extension WITHOUT a manifest `key`, from its ABSOLUTE path. */
export function computeUnpackedExtensionId(absolutePath: string): string {
  return extensionIdFromBytes(Buffer.from(absolutePath, 'utf16le'))
}

/** Pure: ID of an extension whose manifest carries a `key` (base64 DER public key), wherever it lives. */
export function computeExtensionIdFromManifestKey(key: string): string {
  return extensionIdFromBytes(Buffer.from(key, 'base64'))
}

export function getSAExtensionCatalogRoot(): string {
  const override = process.env.OPENMCP_SA_CATALOG_DIR?.trim()
  return path.resolve(override || path.join(process.cwd(), '.openmcp', 'extensions'))
}

/**
 * Mirrors ChromeCDP.hasArenaDirectChatContentScript (kept separate to avoid a circular import;
 * both are covered by tests against the same manifest shapes).
 */
export function manifestSupportsArenaDirectChat(manifest: Record<string, unknown> | null): boolean {
  const contentScripts = manifest?.content_scripts
  if (!Array.isArray(contentScripts)) return false
  const matches = contentScripts.flatMap(script =>
    script && typeof script === 'object' &&
    Array.isArray((script as { matches?: unknown }).matches)
      ? (script as { matches: string[] }).matches
      : [],
  )
  const directChat = matches.includes('*://arena.ai/*') || matches.includes('*://arena.ai/text/direct*')
  const conversations = matches.includes('*://arena.ai/*') || matches.includes('*://arena.ai/c/*')
  return directChat && conversations
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function readVersion(root: string, id: string): SAExtensionVersion | null {
  const base = path.join(root, id)
  const dir = path.join(base, EXTENSION_SUBDIR)
  const manifest = readJsonObject(path.join(dir, 'manifest.json'))
  if (!manifest) return null
  const meta = readJsonObject(path.join(base, META_FILE)) ?? {}
  return {
    id,
    label: nonEmptyString(meta.label) ?? id,
    description: nonEmptyString(meta.description) ?? '',
    dir,
    extensionId: nonEmptyString(manifest.key)
      ? computeExtensionIdFromManifestKey(manifest.key as string)
      : computeUnpackedExtensionId(dir),
    frozenAt: nonEmptyString(meta.frozenAt),
    sourcePath: nonEmptyString(meta.sourcePath),
    sourceBuiltAt: nonEmptyString(meta.sourceBuiltAt),
    manifestName: nonEmptyString(manifest.name),
    manifestVersion: nonEmptyString(manifest.version),
    supportsArena: manifestSupportsArenaDirectChat(manifest),
  }
}

function invalidIdMessage(id: unknown): string {
  return `El id de versión de extensión ${JSON.stringify(id)} no es válido: usa minúsculas, números, ` +
    `".", "_" o "-" (máx. 64) y no uses "${SA_VERSION_DEFAULT}", que está reservado.`
}

/** Newest first (frozenAt), then by id. Staging folders (".staging-*") are never listed. */
export function listSAExtensionVersions(rootOverride?: string): SAExtensionVersion[] {
  const root = path.resolve(rootOverride ?? getSAExtensionCatalogRoot())
  if (!fs.existsSync(root)) return []
  const versions: SAExtensionVersion[] = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isValidSAVersionId(entry.name)) continue
    const version = readVersion(root, entry.name)
    if (version) versions.push(version)
  }
  return versions.sort((a, b) =>
    (b.frozenAt ?? '').localeCompare(a.frozenAt ?? '') || a.id.localeCompare(b.id),
  )
}

export function getSAExtensionVersion(id: string, rootOverride?: string): SAExtensionVersion | null {
  if (!isValidSAVersionId(id)) return null
  return readVersion(path.resolve(rootOverride ?? getSAExtensionCatalogRoot()), id)
}

/** Resolve a pinned id or throw. There is deliberately no fallback to another build. */
export function resolveSAExtensionVersion(id: string, rootOverride?: string): SAExtensionVersion {
  if (!isValidSAVersionId(id)) throw new Error(invalidIdMessage(id))
  const root = path.resolve(rootOverride ?? getSAExtensionCatalogRoot())
  const version = readVersion(root, id)
  if (version) return version
  const available = listSAExtensionVersions(root).map(candidate => candidate.id)
  throw new Error(
    `La versión de extensión "${id}" no existe o está incompleta en ${root}. ` +
    `Disponibles: ${available.length ? available.join(', ') : 'ninguna'}. ` +
    'No se usará otra versión en su lugar: cámbiala en la instancia o vuelve a congelarla.',
  )
}

/**
 * Copy a build into the catalog as an immutable version. Copies into a staging folder and renames
 * it into place, so a half-copied version is never visible. Do not freeze while a build is running.
 */
export function freezeSAExtensionVersion(options: FreezeSAExtensionOptions): SAExtensionVersion {
  const { id } = options
  if (!isValidSAVersionId(id)) throw new Error(invalidIdMessage(id))
  const root = path.resolve(options.root ?? getSAExtensionCatalogRoot())
  const sourceDir = path.resolve(options.sourceDir)
  const sourceManifestPath = path.join(sourceDir, 'manifest.json')
  if (!fs.existsSync(sourceManifestPath)) {
    throw new Error(`No hay manifest.json en "${sourceDir}": no es una build de extensión.`)
  }
  const destination = path.join(root, id)
  if (fs.existsSync(destination)) {
    throw new Error(`La versión "${id}" ya existe. Las versiones congeladas son inmutables: elige otro id.`)
  }

  fs.mkdirSync(root, { recursive: true })
  const staging = path.join(root, `.staging-${id}-${process.pid}-${Date.now()}`)
  try {
    fs.mkdirSync(staging)
    fs.cpSync(sourceDir, path.join(staging, EXTENSION_SUBDIR), { recursive: true })
    if (!readJsonObject(path.join(staging, EXTENSION_SUBDIR, 'manifest.json'))) {
      throw new Error(`El manifest.json de "${sourceDir}" no es un JSON válido.`)
    }
    fs.writeFileSync(path.join(staging, META_FILE), JSON.stringify({
      schema: 1,
      label: options.label?.trim() || id,
      description: options.description?.trim() || '',
      frozenAt: (options.now ?? new Date()).toISOString(),
      sourcePath: sourceDir,
      sourceBuiltAt: fs.statSync(sourceManifestPath).mtime.toISOString(),
    }, null, 2), 'utf8')
    fs.renameSync(staging, destination)
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw error
  }

  const frozen = readVersion(root, id)
  if (!frozen) throw new Error(`La versión "${id}" se copió pero no se pudo leer de vuelta.`)
  return frozen
}
