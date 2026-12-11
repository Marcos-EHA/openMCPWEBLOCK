import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { lstat, link, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export type CanvasTaskStatus = 'review' | 'pending' | 'in_progress' | 'blocked' | 'completed'
export type CanvasBlockerStatus = 'review' | 'active' | 'resolved'
export type CanvasNoteApproval = 'approved' | 'pending' | 'unknown'
export type CanvasIdeaStatus = 'captured' | 'evaluating' | 'accepted' | 'deferred'
export type WorkspaceVerificationCheckStatus = 'passed' | 'failed' | 'inconclusive'

export interface WorkspaceVerificationCheck {
  id: string
  status: WorkspaceVerificationCheckStatus
  summary: string
  source: 'workspace-runtime' | 'browser-interaction'
}

export interface WorkspaceReportVerification {
  status: WorkspaceVerificationCheckStatus
  verifiedAt: string
  checks: WorkspaceVerificationCheck[]
  sentinel?: {
    status: 'reviewed' | 'unavailable' | 'blocked-sensitive'
    model?: string
    summary: string
  }
}

export interface CanvasIdea {
  id: string
  title: string
  description: string
  status: CanvasIdeaStatus
  componentIds: string[]
  assessment: string
  createdAt: string
  createdBy: string
  updatedAt: string
  updatedBy: string
  assessedBy?: string
}

export interface CanvasComponent {
  id: string
  title: string
  description: string
  target: string
  documentView?: string
  alternateTargets?: readonly string[]
}

export const workspaceCanvasReportEvents = new EventEmitter()

export const CANVAS_COMPONENTS: readonly CanvasComponent[] = [
  { id: 'project-plan', title: 'Plan del proyecto', description: 'Ideas accionables, tareas y su estado declarado.', target: 'sec-project-documents', documentView: 'plan' },
  { id: 'project-state', title: 'Estado del proyecto', description: 'Contexto y estado actual persistente del proyecto.', target: 'sec-project-documents', documentView: 'state' },
  { id: 'project-blockers', title: 'Bloqueantes', description: 'Impedimentos registrados, por revisar, activos o resueltos.', target: 'sec-project-documents', documentView: 'blockers' },
  { id: 'project-actas', title: 'Actas', description: 'Acuerdos y notas; la aprobación explícita se conserva.', target: 'sec-project-documents', documentView: 'notes' },
  { id: 'collaboration-findings', title: 'Hallazgos', description: 'Aportes publicados por workers para revisión.', target: 'sec-findings' },
  { id: 'collaboration-convergence', title: 'Convergencia', description: 'Temas en que coinciden varias instancias.', target: 'sec-convergence' },
  { id: 'collaboration-divergence', title: 'Divergencia', description: 'Perspectivas distintas que requieren síntesis.', target: 'sec-divergence' },
  { id: 'collaboration-requests', title: 'Solicitudes entre workers', description: 'Peticiones de información y ayuda entre instancias.', target: 'sec-requests' },
  { id: 'collaboration-issues', title: 'Problemas detectados', description: 'Incidencias publicadas durante la colaboración.', target: 'sec-issues' },
  { id: 'workspace-reports', title: 'Reportes del Workspace', description: 'Observaciones del usuario pendientes de revisión.', target: 'sec-user-reports', alternateTargets: ['classic-user-reports'] },
  { id: 'workspace-logs', title: 'Logs del Workspace', description: 'Registro inteligente de eventos, operaciones e incidencias vinculado a su fuente o entidad.', target: 'sec-workspace-logs', alternateTargets: ['classic-workspace-logs', 'canvas-workspace-logs'] },
  { id: 'workspace-supervision', title: 'Supervisión', description: 'Evaluaciones del orquestador y observaciones de Sentinel.', target: 'sec-supervision' },
  { id: 'workspace-conversation', title: 'Conversación compartida', description: 'Solicitudes y resultados visibles en el Workspace.', target: 'canvas-shared', alternateTargets: ['shared', 'msgs', 'classic-shared', 'classic-msgs'] },
  { id: 'workspace-orchestrator', title: 'Orquestador', description: 'Coordinación Web o conversación local del orquestador.', target: 'canvas-p-coordinator', alternateTargets: ['p-coordinator', 'classic-p-coordinator'] },
  { id: 'workspace-instances', title: 'Instancias y workers', description: 'Paneles de actividad de las instancias conectadas.', target: 'canvas-instances', alternateTargets: ['instances', 'classic-instances'] },
  { id: 'workspace-sentinel', title: 'Sentinel', description: 'Chat y supervisión técnica del Workspace.', target: 'canvas-p-sentinel', alternateTargets: ['p-sentinel', 'classic-p-sentinel'] },
  { id: 'workspace-mcp-connections', title: 'Conexiones MCP del Workspace', description: 'Estado del endpoint MCP, permisos, participantes autorizados y vínculo a una conversación local.', target: 'launch-adapt-settings' },
] as const

export interface CanvasTask {
  id: string
  title: string
  description: string
  status: CanvasTaskStatus
  legacySection?: string
  images?: CanvasTaskImage[]
  updatedAt: string
  updatedBy: string
}

export interface CanvasTaskImage {
  id: string
  filename: string
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
  bytes: number
  altText: string
  createdAt: string
  createdBy: string
}

export interface CanvasBlocker {
  id: string
  title: string
  description: string
  status: CanvasBlockerStatus
  origin?: 'workspace-report'
  target?: string
  componentId?: string
  verification?: WorkspaceReportVerification
  updatedAt?: string
  updatedBy?: string
}

export interface CanvasProjectNote {
  id: string
  file: string
  title: string
  date: string | null
  approval: CanvasNoteApproval
  approvalText: string
  bytes: number
  sections: string[]
  content: string
  createdAt?: string
  createdBy?: string
}

export interface CanvasProjectState {
  title: string
  sections: Array<{ title: string; content: string; updatedAt?: string; updatedBy?: string }>
}

export interface ProjectCanvasRegister {
  schemaVersion: 1
  updatedAt: string
  tasks: CanvasTask[]
  blockers: CanvasBlocker[]
  state: CanvasProjectState
  notes: CanvasProjectNote[]
  ideas?: CanvasIdea[]
  migration?: {
    id: string
    completedAt: string
    sourceHashes: Record<string, string>
    imported: { tasks: number; blockers: number; notes: number }
  }
}

export interface ProjectCanvasMigrationResult {
  migrated: boolean
  removedSources: string[]
  imported: { tasks: number; blockers: number; notes: number }
}

export interface ProjectCanvasMigrationPreview {
  sources: Array<{ file: string; bytes: number }>
  imported: { tasks: number; blockers: number; notes: number }
  tasksByStatus: Record<CanvasTaskStatus, number>
  notesByApproval: Record<CanvasNoteApproval, number>
}

const REGISTER_FILE = join('.openmcp', 'lienzo', 'register.json')
const NOTE_FILE = /^acta-\d{3}-[a-z0-9-]+\.md$/
const MAX_DOCUMENT_BYTES = 300_000
const MAX_NOTE_BYTES = 200_000
export const MAX_CANVAS_IMAGE_BYTES = 5_000_000
const MAX_CANVAS_IMAGES_PER_TASK = 10
const CANVAS_IMAGE_TYPES = {
  'image/jpeg': { extension: '.jpg', signature: (data: Buffer) => data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff },
  'image/png': { extension: '.png', signature: (data: Buffer) => data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/gif': { extension: '.gif', signature: (data: Buffer) => data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6)) },
  'image/webp': { extension: '.webp', signature: (data: Buffer) => data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP' },
} as const
const LEGACY_FILES = [
  '.agents/TAREAS.md',
  '.agents/ESTADO.md',
  '.agents/BLOQUEANTES.md',
] as const

let writeQueue = Promise.resolve()

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseRegisterJson(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
}

function normalizeProjectCanvasRegister(value: unknown): unknown {
  if (!isRecord(value) || typeof value.state !== 'string') return value
  return {
    ...value,
    state: {
      title: 'Estado del proyecto',
      sections: [{ title: 'Estado actual', content: value.state }],
    },
  }
}

function isCanvasTask(value: unknown): value is CanvasTask {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    typeof value.description === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.updatedBy === 'string' &&
    ['review', 'pending', 'in_progress', 'blocked', 'completed'].includes(String(value.status)) &&
    (value.legacySection === undefined || typeof value.legacySection === 'string') &&
    (value.images === undefined || (Array.isArray(value.images) && value.images.every(isCanvasTaskImage)))
}

function isCanvasTaskImage(value: unknown): value is CanvasTaskImage {
  return isRecord(value) &&
    typeof value.id === 'string' && /^[0-9a-f-]{36}$/.test(value.id) &&
    typeof value.filename === 'string' && value.filename.length > 0 && value.filename.length <= 120 &&
    Object.hasOwn(CANVAS_IMAGE_TYPES, String(value.mediaType)) &&
    typeof value.bytes === 'number' && Number.isInteger(value.bytes) &&
    value.bytes > 0 && value.bytes <= MAX_CANVAS_IMAGE_BYTES &&
    typeof value.altText === 'string' && value.altText.length <= 300 &&
    typeof value.createdAt === 'string' && typeof value.createdBy === 'string'
}

function isCanvasIdea(value: unknown): value is CanvasIdea {
  return isRecord(value) &&
    typeof value.id === 'string' && /^I-\d{3,}$/.test(value.id) &&
    typeof value.title === 'string' && value.title.length > 0 && value.title.length <= 160 &&
    typeof value.description === 'string' && value.description.length <= 4000 &&
    ['captured', 'evaluating', 'accepted', 'deferred'].includes(String(value.status)) &&
    Array.isArray(value.componentIds) && value.componentIds.every(componentId =>
      typeof componentId === 'string' && CANVAS_COMPONENTS.some(component => component.id === componentId)) &&
    new Set(value.componentIds).size === value.componentIds.length &&
    typeof value.assessment === 'string' && value.assessment.length <= 4000 &&
    typeof value.createdAt === 'string' && typeof value.createdBy === 'string' &&
    typeof value.updatedAt === 'string' && typeof value.updatedBy === 'string' &&
    (value.assessedBy === undefined || typeof value.assessedBy === 'string')
}

function isCanvasImageMediaType(value: string): value is CanvasTaskImage['mediaType'] {
  return Object.hasOwn(CANVAS_IMAGE_TYPES, value)
}

async function ensureCanvasDirectory(path: string): Promise<void> {
  try {
    await mkdir(path)
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EEXIST') throw error
  }
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Canvas image storage must not use a symbolic link or non-directory path: ${path}`)
  }
}

async function verifyCanvasAssetDirectories(root: string): Promise<void> {
  for (const path of [
    join(root, '.openmcp'),
    join(root, '.openmcp', 'lienzo'),
    join(root, '.openmcp', 'lienzo', 'assets'),
  ]) {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Canvas image storage must not use a symbolic link or non-directory path: ${path}`)
    }
  }
}

function isCanvasBlocker(value: unknown): value is CanvasBlocker {
  if (!isRecord(value)) return false
  const verification = value.verification
  const validVerification = verification === undefined || (
    isRecord(verification) &&
    ['passed', 'failed', 'inconclusive'].includes(String(verification.status)) &&
    typeof verification.verifiedAt === 'string' &&
    Array.isArray(verification.checks) &&
    verification.checks.length <= 20 &&
    verification.checks.every(check =>
      isRecord(check) &&
      typeof check.id === 'string' && check.id.length > 0 && check.id.length <= 100 &&
      ['passed', 'failed', 'inconclusive'].includes(String(check.status)) &&
      typeof check.summary === 'string' &&
      check.summary.length <= 1000 &&
      ['workspace-runtime', 'browser-interaction'].includes(String(check.source)),
    ) &&
    (verification.sentinel === undefined || (
      isRecord(verification.sentinel) &&
      ['reviewed', 'unavailable', 'blocked-sensitive'].includes(String(verification.sentinel.status)) &&
      (verification.sentinel.model === undefined ||
        (typeof verification.sentinel.model === 'string' && verification.sentinel.model.length <= 200)) &&
      typeof verification.sentinel.summary === 'string' &&
      verification.sentinel.summary.length <= 4000
    ))
  )
  return typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    typeof value.description === 'string' &&
    ['review', 'active', 'resolved'].includes(String(value.status)) &&
    (value.origin === undefined || value.origin === 'workspace-report') &&
    (value.target === undefined || typeof value.target === 'string') &&
    (value.componentId === undefined ||
      CANVAS_COMPONENTS.some(component => component.id === value.componentId)) &&
    validVerification &&
    (value.updatedAt === undefined || typeof value.updatedAt === 'string') &&
    (value.updatedBy === undefined || typeof value.updatedBy === 'string')
}

function isCanvasNote(value: unknown): value is CanvasProjectNote {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' &&
    typeof value.file === 'string' &&
    typeof value.title === 'string' &&
    (typeof value.date === 'string' || value.date === null) &&
    ['approved', 'pending', 'unknown'].includes(String(value.approval)) &&
    typeof value.approvalText === 'string' &&
    typeof value.bytes === 'number' &&
    Array.isArray(value.sections) &&
    value.sections.every(section => typeof section === 'string') &&
    typeof value.content === 'string' &&
    (value.createdAt === undefined || typeof value.createdAt === 'string') &&
    (value.createdBy === undefined || typeof value.createdBy === 'string')
}

function isProjectCanvasRegister(value: unknown): value is ProjectCanvasRegister {
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.updatedAt !== 'string' ||
    !Array.isArray(value.tasks) || !value.tasks.every(isCanvasTask) ||
    !Array.isArray(value.blockers) || !value.blockers.every(isCanvasBlocker) ||
    !Array.isArray(value.notes) || !value.notes.every(isCanvasNote) ||
    (value.ideas !== undefined && (!Array.isArray(value.ideas) || !value.ideas.every(isCanvasIdea))) ||
    !isRecord(value.state) || typeof value.state.title !== 'string' ||
    !Array.isArray(value.state.sections)) {
    return false
  }
  return value.state.sections.every(section =>
    isRecord(section) &&
    typeof section.title === 'string' &&
    typeof section.content === 'string' &&
    (section.updatedAt === undefined || typeof section.updatedAt === 'string') &&
    (section.updatedBy === undefined || typeof section.updatedBy === 'string'))
}

function serializedWrite<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation, operation)
  writeQueue = result.then(() => undefined, () => undefined)
  return result
}

export function getProjectCanvasRegisterPath(root = process.cwd()): string {
  return join(root, REGISTER_FILE)
}

async function readRegularFile(path: string, maxBytes: number): Promise<string | null> {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Project document is not a regular file: ${path}`)
  if (info.size > maxBytes) throw new Error(`Project document exceeds the ${maxBytes}-byte limit: ${path}`)
  return readFile(path, 'utf8')
}

export async function readProjectCanvasRegister(root = process.cwd()): Promise<ProjectCanvasRegister> {
  const path = getProjectCanvasRegisterPath(root)
  const text = await readRegularFile(path, 10_000_000)
  if (text === null) throw new Error('The project Canvas has not been initialized. Migrate its legacy records first.')
  let value: unknown
  try {
    value = normalizeProjectCanvasRegister(parseRegisterJson(text))
  } catch (error) {
    throw new Error(`The project Canvas register is invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(value) || value.schemaVersion !== 1) {
    throw new Error('The project Canvas register has an unsupported schema version.')
  }
  if (!isProjectCanvasRegister(value)) {
    throw new Error('The project Canvas register is missing required records.')
  }
  return value
}

async function writeNewRegister(root: string, register: ProjectCanvasRegister): Promise<void> {
  const path = getProjectCanvasRegisterPath(root)
  const dir = join(root, '.openmcp', 'lienzo')
  await mkdir(dir, { recursive: true })
  const tempPath = join(dir, `.register-${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, JSON.stringify(register, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
    await link(tempPath, path)
  } finally {
    await unlink(tempPath).catch(error => {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error
    })
  }
}

async function writeRegister(root: string, register: ProjectCanvasRegister): Promise<void> {
  const path = getProjectCanvasRegisterPath(root)
  const tempPath = join(root, '.openmcp', 'lienzo', `.register-${randomUUID()}.tmp`)
  await writeFile(tempPath, JSON.stringify(register, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
  try {
    await rename(tempPath, path)
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

async function withRegisterLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const dir = join(root, '.openmcp', 'lienzo')
  const lockPath = join(dir, 'register.json.lock')
  await mkdir(dir, { recursive: true })
  let handle
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      handle = await open(lockPath, 'wx')
      break
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'EEXIST') throw error
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  if (!handle) {
    throw new Error(`Canvas register is locked by another writer; if no process is writing, inspect ${lockPath}.`)
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }))
    return await operation()
  } finally {
    await handle.close()
    await unlink(lockPath).catch(error => {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error
    })
  }
}

function sectionContent(markdown: string): CanvasProjectState {
  const lines = markdown.split(/\r?\n/)
  const title = (lines.find(line => line.startsWith('# ')) ?? 'Estado del proyecto').replace(/^#\s+/, '').trim()
  const sections: CanvasProjectState['sections'] = []
  let currentTitle = 'Introducción'
  let currentLines: string[] = []
  const flush = () => {
    const content = currentLines.join('\n').trim()
    if (content) sections.push({ title: currentTitle, content })
  }
  for (const line of lines) {
    const heading = line.match(/^##\s+(.+?)\s*#*\s*$/)
    if (heading) {
      flush()
      currentTitle = heading[1].trim()
      currentLines = []
    } else if (!line.startsWith('# ')) {
      currentLines.push(line)
    }
  }
  flush()
  return { title, sections }
}

function taskSectionStatus(section: string): CanvasTaskStatus {
  return /COMPLETAD[AO]/i.test(section) ? 'completed' : 'review'
}

function importTasks(markdown: string, now: string): CanvasTask[] {
  const tasks: CanvasTask[] = []
  const seen = new Set<string>()
  let section = ''
  let current: { id: string; title: string; description: string[]; section: string; checked: boolean } | null = null
  const flush = () => {
    if (!current) return
    if (seen.has(current.id)) throw new Error(`Duplicate legacy task ID "${current.id}" prevents a lossless migration.`)
    seen.add(current.id)
    const status = current.checked ? 'completed' : taskSectionStatus(current.section)
    tasks.push({
      id: current.id,
      title: current.title,
      description: current.description.join('\n').trim(),
      status,
      legacySection: current.section,
      updatedAt: now,
      updatedBy: 'legacy-import',
    })
  }
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+?)\s*#*\s*$/)?.[1]?.trim()
    if (heading) {
      flush()
      current = null
      section = heading
      continue
    }
    const match = line.match(/^\s*(?:[-*]\s*)?(?:\[([ xX])\]\s*)?(?:#{1,6}\s*)?\[(T-\d+(?:\.\d+)?)\]\s+(.+?)\s*$/)
    if (match) {
      flush()
      const parts = match[3].split(/\s+—\s+/)
      current = {
        id: match[2],
        title: parts[0].trim(),
        description: parts.slice(1),
        section,
        checked: match[1]?.toLowerCase() === 'x',
      }
      continue
    }
    if (current && line.trim()) current.description.push(line.trim())
  }
  flush()
  return tasks
}

function importBlockers(markdown: string): CanvasBlocker[] {
  const blockers: CanvasBlocker[] = []
  let status: CanvasBlockerStatus = 'review'
  let current: { title: string; description: string[] } | null = null
  const flush = () => {
    if (!current) return
    blockers.push({
      id: `B-${String(blockers.length + 1).padStart(3, '0')}`,
      title: current.title,
      description: current.description.join('\n').trim(),
      status,
    })
    current = null
  }
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(.+?)\s*#*\s*$/)?.[1]?.trim()
    if (heading) {
      flush()
      status = /resuelt/i.test(heading) ? 'resolved' : /activ/i.test(heading) ? 'review' : 'review'
      continue
    }
    const item = line.match(/^\s*[-*]\s+(.+?)\s*$/)
    if (item) {
      flush()
      current = { title: item[1], description: [] }
    } else if (current && line.trim()) {
      current.description.push(line.trim())
    } else if (line.trim() && !line.startsWith('# ')) {
      current = { title: line.trim(), description: [] }
    }
  }
  flush()
  return blockers
}

function parseNote(file: string, content: string): CanvasProjectNote {
  const lines = content.split(/\r?\n/)
  const title = (lines.find(line => line.startsWith('# ')) ?? file).replace(/^#\s+/, '').trim()
  const date = /^Fecha:\s*(\S+)/m.exec(content)?.[1] ?? null
  const approvalText = /^Aprobaci\S*n del usuario:\s*(.+)$/m.exec(content)?.[1]?.trim() ?? ''
  const approval: CanvasNoteApproval = /^aprobad[ao]\b/i.test(approvalText)
    ? 'approved'
    : /^pendiente\b/i.test(approvalText) ? 'pending' : 'unknown'
  return {
    id: file.replace(/\.md$/i, ''),
    file,
    title,
    date,
    approval,
    approvalText,
    bytes: Buffer.byteLength(content, 'utf8'),
    sections: lines.filter(line => line.startsWith('## ')).map(line => line.slice(3).trim()),
    content,
  }
}

async function collectLegacySources(root: string): Promise<Map<string, string>> {
  const sources = new Map<string, string>()
  for (const relative of LEGACY_FILES) {
    const content = await readRegularFile(join(root, ...relative.split('/')), MAX_DOCUMENT_BYTES)
    if (content !== null) sources.set(relative, content)
  }
  const notesDir = join(root, '.openmcp', 'project-notes')
  let names: string[] = []
  try {
    names = await readdir(notesDir)
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error
  }
  for (const name of names.filter(item => NOTE_FILE.test(item)).sort()) {
    const relative = `.openmcp/project-notes/${name}`
    const content = await readRegularFile(join(root, '.openmcp', 'project-notes', name), MAX_NOTE_BYTES)
    if (content !== null) sources.set(relative, content)
  }
  return sources
}

export async function previewLegacyProjectDocuments(root = process.cwd()): Promise<ProjectCanvasMigrationPreview> {
  const sources = await collectLegacySources(root)
  if (sources.size === 0) throw new Error('No legacy project records were found to migrate.')
  const now = new Date().toISOString()
  const tasks = importTasks(sources.get('.agents/TAREAS.md') ?? '', now)
  const blockers = importBlockers(sources.get('.agents/BLOQUEANTES.md') ?? '')
  const notes = [...sources.entries()]
    .filter(([path]) => path.startsWith('.openmcp/project-notes/'))
    .map(([path, content]) => parseNote(path.split('/').pop()!, content))
  const tasksByStatus: ProjectCanvasMigrationPreview['tasksByStatus'] = {
    review: 0,
    pending: 0,
    in_progress: 0,
    blocked: 0,
    completed: 0,
  }
  const notesByApproval: ProjectCanvasMigrationPreview['notesByApproval'] = {
    approved: 0,
    pending: 0,
    unknown: 0,
  }
  for (const task of tasks) tasksByStatus[task.status] += 1
  for (const note of notes) notesByApproval[note.approval] += 1
  return {
    sources: [...sources.entries()].map(([file, content]) => ({ file, bytes: Buffer.byteLength(content, 'utf8') })),
    imported: { tasks: tasks.length, blockers: blockers.length, notes: notes.length },
    tasksByStatus,
    notesByApproval,
  }
}

function hash(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

async function removeMigratedSources(
  root: string,
  sources: Map<string, string>,
  sourceHashes: Record<string, string>,
): Promise<string[]> {
  const removed: string[] = []
  for (const [relative, original] of sources) {
    if (sourceHashes[relative] !== hash(original)) {
      throw new Error(`Legacy source changed since migration and was preserved: ${relative}`)
    }
    const current = await readRegularFile(join(root, ...relative.split('/')), MAX_DOCUMENT_BYTES)
    if (current === null) continue
    if (hash(current) !== sourceHashes[relative]) {
      throw new Error(`Legacy source changed during migration and was preserved: ${relative}`)
    }
    await unlink(join(root, ...relative.split('/')))
    removed.push(relative)
  }
  return removed
}

export async function migrateLegacyProjectDocuments(root = process.cwd()): Promise<ProjectCanvasMigrationResult> {
  return serializedWrite(() => withRegisterLock(root, async () => {
    const sources = await collectLegacySources(root)
    const registerPath = getProjectCanvasRegisterPath(root)
    const existingText = await readRegularFile(registerPath, 10_000_000)
    if (existingText !== null) {
      let existing: ProjectCanvasRegister
      try {
        existing = normalizeProjectCanvasRegister(parseRegisterJson(existingText)) as ProjectCanvasRegister
      } catch (error) {
        throw new Error(`Cannot migrate over an invalid Canvas register: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!isProjectCanvasRegister(existing)) {
        throw new Error('Cannot migrate over an invalid or incomplete Canvas register.')
      }
      if (!existing.migration) {
        throw new Error('The Canvas register already exists without a legacy migration record; no files were changed.')
      }
      const removedSources = await removeMigratedSources(root, sources, existing.migration.sourceHashes)
      return { migrated: false, removedSources, imported: existing.migration.imported }
    }
    if (sources.size === 0) {
      throw new Error('No legacy project records were found to migrate.')
    }
    const now = new Date().toISOString()
    const taskText = sources.get('.agents/TAREAS.md') ?? ''
    const stateText = sources.get('.agents/ESTADO.md') ?? ''
    const blockerText = sources.get('.agents/BLOQUEANTES.md') ?? ''
    const notes = [...sources.entries()]
      .filter(([path]) => path.startsWith('.openmcp/project-notes/'))
      .map(([path, content]) => parseNote(path.split('/').pop()!, content))
    const tasks = importTasks(taskText, now)
    const blockers = importBlockers(blockerText)
    const imported = { tasks: tasks.length, blockers: blockers.length, notes: notes.length }
    const sourceHashes = Object.fromEntries([...sources.entries()].map(([path, content]) => [path, hash(content)]))
    const register: ProjectCanvasRegister = {
      schemaVersion: 1,
      updatedAt: now,
      tasks,
      blockers,
      state: sectionContent(stateText),
      notes,
      migration: { id: randomUUID(), completedAt: now, sourceHashes, imported },
    }
    await writeNewRegister(root, register)
    const verified = await readProjectCanvasRegister(root)
    if (verified.tasks.length !== imported.tasks ||
      verified.blockers.length !== imported.blockers ||
      verified.notes.length !== imported.notes ||
      Object.keys(verified.migration?.sourceHashes ?? {}).length !== sources.size) {
      throw new Error('Canvas migration verification failed; legacy sources were preserved.')
    }
    const removedSources = await removeMigratedSources(root, sources, sourceHashes)
    return { migrated: true, removedSources, imported }
  }))
}

export async function updateProjectCanvasTask(
  id: string,
  status: CanvasTaskStatus,
  updatedBy: string,
  root = process.cwd(),
): Promise<CanvasTask> {
  return serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const task = register.tasks.find(item => item.id === id)
    if (!task) throw new Error(`Canvas task "${id}" was not found.`)
    task.status = status
    task.updatedAt = new Date().toISOString()
    task.updatedBy = updatedBy
    register.updatedAt = task.updatedAt
    await writeRegister(root, register)
    return task
  }))
}

export async function createProjectCanvasTask(
  title: string,
  description: string,
  createdBy: string,
  root = process.cwd(),
): Promise<CanvasTask> {
  return serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const highestId = register.tasks.reduce((max, item) => {
      const number = /^T-(\d+)/.exec(item.id)?.[1]
      return number ? Math.max(max, Number(number)) : max
    }, 0)
    const now = new Date().toISOString()
    const task: CanvasTask = {
      id: `T-${String(highestId + 1).padStart(3, '0')}`,
      title,
      description,
      status: 'pending',
      updatedAt: now,
      updatedBy: createdBy,
    }
    register.tasks.push(task)
    register.updatedAt = now
    await writeRegister(root, register)
    return task
  }))
}

function validateCanvasIdeaComponents(componentIds: string[]): string[] {
  if (componentIds.length > 20) throw new Error('An idea can link to at most 20 Workspace components.')
  if (new Set(componentIds).size !== componentIds.length) {
    throw new Error('An idea cannot link the same Workspace component more than once.')
  }
  const knownIds = new Set(CANVAS_COMPONENTS.map(component => component.id))
  const unknown = componentIds.find(id => !knownIds.has(id))
  if (unknown) throw new Error(`Unknown Workspace component "${unknown}".`)
  return [...componentIds]
}

export async function createProjectCanvasIdea(
  title: string,
  description: string,
  componentIds: string[],
  createdBy: string,
  root = process.cwd(),
): Promise<CanvasIdea> {
  const normalizedTitle = title.trim()
  const normalizedDescription = description.trim()
  if (!normalizedTitle || normalizedTitle.length > 160) throw new Error('Idea title must be 1-160 characters.')
  if (!normalizedDescription || normalizedDescription.length > 4000) {
    throw new Error('Idea description must be 1-4000 characters.')
  }
  const components = validateCanvasIdeaComponents(componentIds)
  return serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const highestId = (register.ideas ?? []).reduce((max, idea) => {
      const number = /^I-(\d+)$/.exec(idea.id)?.[1]
      return number ? Math.max(max, Number(number)) : max
    }, 0)
    const now = new Date().toISOString()
    const idea: CanvasIdea = {
      id: `I-${String(highestId + 1).padStart(3, '0')}`,
      title: normalizedTitle,
      description: normalizedDescription,
      status: 'captured',
      componentIds: components,
      assessment: '',
      createdAt: now,
      createdBy,
      updatedAt: now,
      updatedBy: createdBy,
    }
    register.ideas = [...(register.ideas ?? []), idea]
    register.updatedAt = now
    await writeRegister(root, register)
    return idea
  }))
}

export async function updateProjectCanvasIdea(
  id: string,
  update: {
    title?: string
    description?: string
    status?: CanvasIdeaStatus
    componentIds?: string[]
    assessment?: string
  },
  updatedBy: string,
  root = process.cwd(),
): Promise<CanvasIdea> {
  if (!/^I-\d{3,}$/.test(id)) throw new Error('A valid Canvas idea ID is required.')
  if (update.status !== undefined &&
    !['captured', 'evaluating', 'accepted', 'deferred'].includes(update.status)) {
    throw new Error('Idea status must be captured, evaluating, accepted, or deferred.')
  }
  const title = update.title?.trim()
  if (update.title !== undefined && (!title || title.length > 160)) {
    throw new Error('Idea title must be 1-160 characters.')
  }
  const description = update.description?.trim()
  if (update.description !== undefined && (!description || description.length > 4000)) {
    throw new Error('Idea description must be 1-4000 characters.')
  }
  const assessment = update.assessment?.trim()
  if (update.assessment !== undefined && assessment!.length > 4000) {
    throw new Error('Idea assessment must be no longer than 4000 characters.')
  }
  const components = update.componentIds === undefined
    ? undefined
    : validateCanvasIdeaComponents(update.componentIds)
  if (Object.keys(update).length === 0) throw new Error('At least one idea field must be provided.')

  return serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const idea = (register.ideas ?? []).find(item => item.id === id)
    if (!idea) throw new Error(`Canvas idea "${id}" was not found.`)
    if (title !== undefined) idea.title = title
    if (description !== undefined) idea.description = description
    if (update.status !== undefined) idea.status = update.status
    if (components !== undefined) idea.componentIds = components
    if (assessment !== undefined) {
      idea.assessment = assessment
      idea.assessedBy = updatedBy
    }
    idea.updatedAt = new Date().toISOString()
    idea.updatedBy = updatedBy
    register.updatedAt = idea.updatedAt
    await writeRegister(root, register)
    return idea
  }))
}

export async function addProjectCanvasTaskImage(
  taskId: string,
  filename: string,
  mediaType: string,
  altText: string,
  data: Buffer,
  createdBy: string,
  root = process.cwd(),
): Promise<CanvasTaskImage> {
  if (!isCanvasImageMediaType(mediaType)) {
    throw new Error('Canvas images must be JPEG, PNG, GIF, or WebP.')
  }
  const imageType = CANVAS_IMAGE_TYPES[mediaType]
  if (!data.length || data.length > MAX_CANVAS_IMAGE_BYTES) {
    throw new Error(`Canvas images must be between 1 byte and ${MAX_CANVAS_IMAGE_BYTES} bytes.`)
  }
  if (!imageType.signature(data)) throw new Error('The image data does not match its declared file type.')
  const safeFilename = filename.replaceAll('\\', '/').split('/').pop()?.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!safeFilename || safeFilename.length > 120) throw new Error('Image filename must be 1-120 characters.')
  const description = altText.trim()
  if (!description || description.length > 300) throw new Error('Image description must be 1-300 characters.')

  return serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const task = register.tasks.find(item => item.id === taskId)
    if (!task) throw new Error(`Canvas task "${taskId}" was not found.`)
    if ((task.images?.length ?? 0) >= MAX_CANVAS_IMAGES_PER_TASK) {
      throw new Error(`Canvas tasks can have at most ${MAX_CANVAS_IMAGES_PER_TASK} images.`)
    }

    const projectDirectory = join(root, '.openmcp')
    const canvasDirectory = join(projectDirectory, 'lienzo')
    const assetsDirectory = join(canvasDirectory, 'assets')
    await ensureCanvasDirectory(projectDirectory)
    await ensureCanvasDirectory(canvasDirectory)
    await ensureCanvasDirectory(assetsDirectory)
    const id = randomUUID()
    const assetPath = join(assetsDirectory, id + imageType.extension)
    const image: CanvasTaskImage = {
      id,
      filename: safeFilename,
      mediaType,
      bytes: data.length,
      altText: description,
      createdAt: new Date().toISOString(),
      createdBy,
    }
    await writeFile(assetPath, data, { flag: 'wx' })
    task.images = [...(task.images ?? []), image]
    register.updatedAt = image.createdAt
    try {
      await writeRegister(root, register)
    } catch (error) {
      await unlink(assetPath).catch(cleanupError => {
        if (!cleanupError || typeof cleanupError !== 'object' ||
          !('code' in cleanupError) || cleanupError.code !== 'ENOENT') throw cleanupError
      })
      throw error
    }
    return image
  }))
}

export async function readProjectCanvasTaskImage(
  taskId: string,
  imageId: string,
  root = process.cwd(),
): Promise<{ image: CanvasTaskImage; data: Buffer }> {
  if (!/^[0-9a-f-]{36}$/.test(imageId)) throw new Error('A valid Canvas image ID is required.')
  const register = await readProjectCanvasRegister(root)
  const task = register.tasks.find(item => item.id === taskId)
  const image = task?.images?.find(item => item.id === imageId)
  if (!task || !image) throw new Error(`Canvas image "${imageId}" was not found for task "${taskId}".`)
  await verifyCanvasAssetDirectories(root)
  const extension = CANVAS_IMAGE_TYPES[image.mediaType].extension
  const assetPath = join(root, '.openmcp', 'lienzo', 'assets', image.id + extension)
  const info = await lstat(assetPath)
  if (info.isSymbolicLink() || !info.isFile() || info.size !== image.bytes || info.size > MAX_CANVAS_IMAGE_BYTES) {
    throw new Error(`Canvas image file is missing or invalid: ${image.id}`)
  }
  const data = await readFile(assetPath)
  if (!CANVAS_IMAGE_TYPES[image.mediaType].signature(data)) {
    throw new Error(`Canvas image file content does not match its metadata: ${image.id}`)
  }
  return { image, data }
}

export async function updateProjectCanvasStateSection(
  title: string,
  content: string,
  updatedBy: string,
  root = process.cwd(),
): Promise<CanvasProjectState['sections'][number]> {
  return serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const matches = register.state.sections.filter(section => section.title.toLocaleLowerCase() === title.toLocaleLowerCase())
    if (matches.length > 1) throw new Error(`Canvas state contains duplicate section "${title}".`)
    const section = matches[0] ?? { title, content: '' }
    section.title = matches[0]?.title ?? title
    section.content = content
    const now = new Date().toISOString()
    section.updatedAt = now
    section.updatedBy = updatedBy
    if (!matches.length) register.state.sections.push(section)
    register.updatedAt = now
    await writeRegister(root, register)
    return section
  }))
}

export async function createProjectCanvasBlocker(
  title: string,
  description: string,
  createdBy: string,
  root = process.cwd(),
  metadata?: { origin: 'workspace-report'; target: string; componentId?: string },
): Promise<CanvasBlocker> {
  return serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const highestId = register.blockers.reduce((max, blocker) => {
      const number = /^B-(\d+)/.exec(blocker.id)?.[1]
      return number ? Math.max(max, Number(number)) : max
    }, 0)
    const now = new Date().toISOString()
    const blocker: CanvasBlocker = {
      id: `B-${String(highestId + 1).padStart(3, '0')}`,
      title,
      description,
      status: 'review',
      ...(metadata ? metadata : {}),
      updatedAt: now,
      updatedBy: createdBy,
    }
    register.blockers.push(blocker)
    register.updatedAt = now
    await writeRegister(root, register)
    return blocker
  }))
}

export async function createProjectCanvasReport(
  target: string,
  description: string,
  createdBy: string,
  root = process.cwd(),
  componentId?: string,
): Promise<CanvasBlocker> {
  if (componentId && !CANVAS_COMPONENTS.some(component => component.id === componentId)) {
    throw new Error(`Unknown Workspace component "${componentId}".`)
  }
  const report = await createProjectCanvasBlocker(
    'Reporte del Workspace',
    description,
    createdBy,
    root,
    { origin: 'workspace-report', target, ...(componentId ? { componentId } : {}) },
  )
  workspaceCanvasReportEvents.emit('changed', report)
  return report
}

export async function updateProjectCanvasBlocker(
  id: string,
  status: CanvasBlockerStatus,
  updatedBy: string,
  root = process.cwd(),
): Promise<CanvasBlocker> {
  const blocker = await serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const blocker = register.blockers.find(item => item.id === id)
    if (!blocker) throw new Error(`Canvas blocker "${id}" was not found.`)
    blocker.status = status
    blocker.updatedAt = new Date().toISOString()
    blocker.updatedBy = updatedBy
    register.updatedAt = blocker.updatedAt
    await writeRegister(root, register)
    return blocker
  }))
  if (blocker.origin === 'workspace-report') workspaceCanvasReportEvents.emit('changed', blocker)
  return blocker
}

export async function updateProjectCanvasReportVerification(
  id: string,
  verification: WorkspaceReportVerification,
  updatedBy: string,
  root = process.cwd(),
): Promise<CanvasBlocker> {
  const blocker = await serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const blocker = register.blockers.find(item => item.id === id)
    if (!blocker || blocker.origin !== 'workspace-report') {
      throw new Error(`Workspace report "${id}" was not found.`)
    }
    blocker.verification = verification
    blocker.updatedAt = new Date().toISOString()
    blocker.updatedBy = updatedBy
    register.updatedAt = blocker.updatedAt
    await writeRegister(root, register)
    return blocker
  }))
  workspaceCanvasReportEvents.emit('changed', blocker)
  return blocker
}

export async function createProjectCanvasActa(
  title: string,
  body: string,
  createdBy: string,
  root = process.cwd(),
): Promise<CanvasProjectNote> {
  return serializedWrite(() => withRegisterLock(root, async () => {
    const register = await readProjectCanvasRegister(root)
    const highestId = register.notes.reduce((max, note) => {
      const number = /^acta-(\d{3})-/.exec(note.file)?.[1]
      return number ? Math.max(max, Number(number)) : max
    }, 0)
    if (highestId >= 999) throw new Error('Canvas acta numbering reached its three-digit limit.')
    const slug = title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)
    if (!slug) throw new Error('Acta title must contain at least one letter or number.')
    const file = `acta-${String(highestId + 1).padStart(3, '0')}-${slug}.md`
    const date = new Date().toISOString().slice(0, 10)
    const createdAt = new Date().toISOString()
    const content = `# ${title}\n\nFecha: ${date}\nAprobación del usuario: PENDIENTE\n\n${body.trim()}\n`
    const note = parseNote(file, content)
    note.createdAt = createdAt
    note.createdBy = createdBy
    register.notes.push(note)
    register.updatedAt = createdAt
    await writeRegister(root, register)
    return note
  }))
}

export async function setProjectCanvasActaApproval(
  file: string,
  approval: Extract<CanvasNoteApproval, 'approved' | 'pending'>,
  userApproved: boolean,
  root = process.cwd(),
): Promise<CanvasProjectNote> {
  return serializedWrite(() => withRegisterLock(root, async () => {
    if (userApproved !== true) {
      throw new Error('Changing an acta approval requires explicit user approval.')
    }
    if (!NOTE_FILE.test(file)) throw new Error('A valid acta filename is required.')
    const register = await readProjectCanvasRegister(root)
    const note = register.notes.find(item => item.file === file)
    if (!note) throw new Error(`Canvas acta "${file}" was not found.`)
    note.approval = approval
    note.approvalText = approval === 'approved' ? 'APROBADA' : 'PENDIENTE'
    const approvalLine = /^Aprobaci\S*n del usuario:\s*.+$/m
    note.content = approvalLine.test(note.content)
      ? note.content.replace(approvalLine, `Aprobación del usuario: ${note.approvalText}`)
      : `${note.content.trimEnd()}\n\nAprobación del usuario: ${note.approvalText}\n`
    register.updatedAt = new Date().toISOString()
    await writeRegister(root, register)
    return note
  }))
}
