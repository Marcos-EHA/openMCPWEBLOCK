import fs from 'fs'
import os from 'os'
import path from 'path'
import { isValidSAVersionId, resolveSAExtensionVersion, SA_VERSION_DEFAULT } from '../SAExtensionCatalog.js'

export interface MasterSessionSource {
  id: string
  name: string
  profileDir: string
  debugPort: number
  platformId: 'chatgpt' | 'claude' | 'zai' | 'chatx' | 'kimi' | 'arena' | 'useai' | 'qwen' | 'deepseek' | 'gemini' | 'grok' | 'perplexity'
  /**
   * Frozen SuperAssistant build (SAExtensionCatalog id) this source's Chrome must run. Absent means
   * the historical behaviour (the global build). Applied at launch by MasterSessionController.
   */
  extensionVersion?: string
}

interface MasterSessionRegistry {
  version: 1
  sources: MasterSessionSource[]
}

const DEFAULT_SOURCE: MasterSessionSource = {
  id: 'loco-verde',
  name: 'Loco Verde',
  profileDir: 'master-session',
  debugPort: 9227,
  platformId: 'chatgpt',
}

function getDataDir(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(localAppData, 'openMCPWEBLOCK')
}

function getRegistryPath(): string {
  return path.join(getDataDir(), 'master-sessions.json')
}

function validateRegistry(value: unknown): MasterSessionRegistry {
  if (!value || typeof value !== 'object') {
    throw new Error('Master Session registry is invalid.')
  }
  const registry = value as Partial<MasterSessionRegistry>
  if (registry.version !== 1 || !Array.isArray(registry.sources)) {
    throw new Error('Master Session registry has an unsupported format.')
  }

  const ids = new Set<string>()
  const ports = new Set<number>()
  for (const source of registry.sources) {
    const platformId = source && typeof source === 'object'
      ? (source as Partial<MasterSessionSource>).platformId ?? 'chatgpt'
      : undefined
    if (
      !source ||
      typeof source !== 'object' ||
      typeof source.id !== 'string' ||
      typeof source.name !== 'string' ||
      typeof source.profileDir !== 'string' ||
      typeof source.debugPort !== 'number' ||
      (platformId !== 'chatgpt' && platformId !== 'claude' && platformId !== 'zai' &&
        platformId !== 'chatx' && platformId !== 'kimi' && platformId !== 'arena' &&
        platformId !== 'useai' &&
        platformId !== 'qwen' && platformId !== 'deepseek' && platformId !== 'gemini' &&
        platformId !== 'grok' && platformId !== 'perplexity') ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.id) ||
      !source.name.trim() ||
      path.isAbsolute(source.profileDir) ||
      source.profileDir.split(/[\\/]/).includes('..') ||
      !Number.isInteger(source.debugPort) ||
      source.debugPort < 1 ||
      source.debugPort > 65535 ||
      ids.has(source.id) ||
      ports.has(source.debugPort)
    ) {
      throw new Error('Master Session registry contains an invalid or duplicate source.')
    }
    // Format only: whether the version still exists in the catalog is checked when it is chosen and
    // again at launch, so a version removed later does not make every source unreadable.
    if (source.extensionVersion !== undefined) {
      if (source.extensionVersion === SA_VERSION_DEFAULT) {
        delete source.extensionVersion
      } else if (!isValidSAVersionId(source.extensionVersion)) {
        throw new Error(
          `Master Session source "${source.id}" has an invalid extensionVersion ` +
          `${JSON.stringify(source.extensionVersion)}: use a frozen SuperAssistant version id or remove the field.`,
        )
      }
    }
    source.platformId = platformId
    ids.add(source.id)
    ports.add(source.debugPort)
  }
  return registry as MasterSessionRegistry
}

function saveRegistry(registry: MasterSessionRegistry): void {
  fs.mkdirSync(getDataDir(), { recursive: true })
  const tempPath = `${getRegistryPath()}.${process.pid}.tmp`
  fs.writeFileSync(tempPath, JSON.stringify(registry, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tempPath, getRegistryPath())
}

export function listMasterSessionSources(): MasterSessionSource[] {
  const registryPath = getRegistryPath()
  if (!fs.existsSync(registryPath)) {
    const initial: MasterSessionRegistry = { version: 1, sources: [{ ...DEFAULT_SOURCE }] }
    saveRegistry(initial)
    return initial.sources
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'))
  } catch (error) {
    throw new Error(
      `Could not read Master Session registry: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return validateRegistry(parsed).sources
}

export function getMasterSessionSource(sourceId: string): MasterSessionSource {
  const source = listMasterSessionSources().find(candidate => candidate.id === sourceId)
  if (!source) {
    throw new Error(`Unknown Master Session source "${sourceId}". Choose a registered account source.`)
  }
  return source
}

export function findMasterSessionSourceByName(name: string): MasterSessionSource | undefined {
  const normalizedName = name.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
  if (!normalizedName) return undefined
  return listMasterSessionSources().find(
    source => source.name.toLocaleLowerCase() === normalizedName,
  )
}

/**
 * Find a Master Session source by platformId.
 * Returns the first matching source, or undefined if none registered.
 */
export function findMasterSessionSourceByPlatform(
  platformId: MasterSessionSource['platformId'],
): MasterSessionSource | undefined {
  return listMasterSessionSources().find(source => source.platformId === platformId)
}

export function createMasterSessionSource(
  name: string,
  platformId: MasterSessionSource['platformId'] = 'chatgpt',
): MasterSessionSource {
  const normalizedName = name.trim().replace(/\s+/g, ' ')
  if (!normalizedName) throw new Error('Enter a name for the Master Session source.')

  const existingSource = findMasterSessionSourceByName(normalizedName)
  if (existingSource) {
    throw new Error(
      `A Master Session source named "${normalizedName}" already exists as ` +
      `"${existingSource.name}" (${existingSource.id}). Reuse it with ` +
      `/mcp master-session open ${existingSource.id} instead of adding it again.`,
    )
  }
  const sources = listMasterSessionSources()

  const baseId = normalizedName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
  if (!baseId) throw new Error('The Master Session name must contain at least one letter or number.')
  const dataDir = getDataDir()
  let id = baseId
  let suffix = 2
  while (true) {
    const candidateProfileDir = path.join('master-sessions', id)
    const candidateProfilePath = path.resolve(dataDir, candidateProfileDir)
    const profilePathRegistered = sources.some(source =>
      path.resolve(dataDir, source.profileDir).toLocaleLowerCase() ===
        candidateProfilePath.toLocaleLowerCase(),
    )
    if (
      !sources.some(source => source.id === id) &&
      !profilePathRegistered &&
      !fs.existsSync(candidateProfilePath)
    ) {
      break
    }
    id = `${baseId}-${suffix++}`
  }

  const profileDir = path.join('master-sessions', id)
  const debugPort = Math.max(9399, ...sources.map(source => source.debugPort)) + 1
  if (debugPort > 9499) throw new Error('The Master Session debug-port range is full.')

  const source: MasterSessionSource = { id, name: normalizedName, profileDir, debugPort, platformId }
  fs.mkdirSync(path.join(dataDir, profileDir, 'Default'), { recursive: true })
  saveRegistry({ version: 1, sources: [...sources, source] })
  return source
}

export function getOrCreateMasterSessionSource(
  name: string,
  platformId: MasterSessionSource['platformId'],
): { source: MasterSessionSource; created: boolean } {
  const existingSource = findMasterSessionSourceByName(name)
  if (existingSource) {
    if (existingSource.platformId !== platformId) {
      throw new Error(
        `A Master Session source named "${existingSource.name}" already exists as ` +
        `${existingSource.platformId} (${existingSource.id}); it cannot be reused for ${platformId}.`,
      )
    }
    return { source: existingSource, created: false }
  }
  return { source: createMasterSessionSource(name, platformId), created: true }
}

export function removeMasterSessionSource(
  sourceId: string,
  options: { purgeProfile?: boolean } = {},
): MasterSessionSource {
  if (sourceId === DEFAULT_SOURCE.id) {
    throw new Error(`The default Master Session "${sourceId}" cannot be removed.`)
  }

  const sources = listMasterSessionSources()
  const source = sources.find(candidate => candidate.id === sourceId)
  if (!source) {
    throw new Error(`Unknown Master Session source "${sourceId}".`)
  }

  saveRegistry({ version: 1, sources: sources.filter(candidate => candidate.id !== sourceId) })

  // Clean up the Chrome profile directory to avoid stale credentials on re-registration
  if (options.purgeProfile !== false) {
    const profilePath = path.join(getDataDir(), source.profileDir)
    if (fs.existsSync(profilePath)) {
      fs.rmSync(profilePath, { recursive: true, force: true })
    }
  }

  return source
}

export function getMasterSessionProfilePath(source: MasterSessionSource): string {
  return path.join(getDataDir(), source.profileDir)
}

/**
 * Wipe Chrome profile data for a registered source without removing it from the registry.
 * The source keeps its id, name, port and platformId but launches with a fresh profile.
 */
export function resetMasterSessionProfile(sourceId: string): MasterSessionSource {
  const source = getMasterSessionSource(sourceId)
  const profilePath = path.join(getDataDir(), source.profileDir)
  if (fs.existsSync(profilePath)) {
    fs.rmSync(profilePath, { recursive: true, force: true })
  }
  fs.mkdirSync(path.join(profilePath, 'Default'), { recursive: true })
  return source
}

/**
 * Pin a source to a frozen SuperAssistant build (SAExtensionCatalog id), or clear the pin with
 * undefined / null / "" / "default" (the historical behaviour: the global build). The version must
 * exist in the catalog NOW, so a typo fails here and not at the next launch; a version removed later
 * still fails explicitly at launch, never as a silent fallback to another build. It takes effect the
 * next time the source's Chrome is launched.
 */
export function setMasterSessionExtensionVersion(
  sourceId: string,
  extensionVersion: string | null | undefined,
): MasterSessionSource {
  const sources = listMasterSessionSources()
  const index = sources.findIndex(candidate => candidate.id === sourceId)
  if (index < 0) {
    throw new Error(`Unknown Master Session source "${sourceId}". Choose a registered account source.`)
  }
  const requested = extensionVersion?.trim() ?? ''
  const updated: MasterSessionSource = { ...sources[index]! }
  if (!requested || requested === SA_VERSION_DEFAULT) {
    delete updated.extensionVersion
  } else {
    resolveSAExtensionVersion(requested)
    updated.extensionVersion = requested
  }
  saveRegistry({
    version: 1,
    sources: sources.map((candidate, position) => position === index ? updated : candidate),
  })
  return updated
}
