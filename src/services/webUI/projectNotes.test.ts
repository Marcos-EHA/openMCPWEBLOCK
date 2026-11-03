import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectCanvasRegister } from '../collaboration/ProjectCanvasStore.js'
import { getProjectCanvasRegisterPath, migrateLegacyProjectDocuments } from '../collaboration/ProjectCanvasStore.js'
import {
  MAX_BRIEF_CHARS,
  getProjectNoteContent,
  getProjectNotesPayload,
  getProjectWorkspacePayload,
  projectPageHtml,
} from './projectNotes.js'

const created: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'openmcp-canvas-ui-'))
  created.push(dir)
  return dir
}

async function writeRegister(root: string, notes: ProjectCanvasRegister['notes']): Promise<void> {
  await mkdir(join(root, '.openmcp', 'lienzo'), { recursive: true })
  const register: ProjectCanvasRegister = {
    schemaVersion: 1,
    updatedAt: '2026-10-21T00:00:00.000Z',
    tasks: [],
    blockers: [],
    state: { title: 'Estado', sections: [] },
    notes,
  }
  await writeFile(getProjectCanvasRegisterPath(root), JSON.stringify(register), 'utf8')
}

function note(file: string, content: string): ProjectCanvasRegister['notes'][number] {
  const lines = content.split(/\r?\n/)
  const title = (lines.find(line => line.startsWith('# ')) ?? file).replace(/^#\s+/, '')
  const date = /^Fecha:\s*(\S+)/m.exec(content)?.[1] ?? null
  const approvalText = /^Aprobaci\S*n del usuario:\s*(.+)$/m.exec(content)?.[1]?.trim() ?? ''
  const approval = /^aprobad[ao]\b/i.test(approvalText) ? 'approved' :
    /^pendiente\b/i.test(approvalText) ? 'pending' : 'unknown'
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

afterAll(async () => {
  for (const dir of created) await rm(dir, { recursive: true, force: true })
})

const approvedNote = [
  '# Acta 900 - Prueba aprobada',
  '',
  'Fecha: 2026-10-20',
  'Aprobación del usuario: APROBADA',
  '',
  '## 1. Datos',
  '- [C] hecho comprobado uno',
  '- [I] suposición que no debe entrar',
  '- [R] corrección que sí debe entrar',
  '- [?] duda que no debe entrar',
].join('\n')

const pendingNote = [
  '# Acta 901 - Prueba pendiente',
  'Fecha: 2026-10-21',
  'Aprobación del usuario: PENDIENTE',
  '## 1. Datos',
  '- [C] hecho de un acta pendiente que no debe entrar',
].join('\n')

describe('getProjectNotesPayload con actas del Lienzo', () => {
  test('solo resume las aprobadas y solo con líneas comprobadas o corregidas', async () => {
    const root = await tempDir()
    await writeRegister(root, [
      note('acta-900-aprobada.md', approvedNote),
      note('acta-901-pendiente.md', pendingNote),
    ])

    const payload = await getProjectNotesPayload(root)

    expect(payload.notes.map(item => item.file)).toEqual(['acta-900-aprobada.md', 'acta-901-pendiente.md'])
    expect(payload.brief).toContain('hecho comprobado uno')
    expect(payload.brief).toContain('corrección que sí debe entrar')
    expect(payload.brief).not.toContain('suposición')
    expect(payload.brief).not.toContain('duda que no debe entrar')
    expect(payload.brief).not.toContain('acta pendiente')
    expect(payload.briefChars).toBe(payload.brief.length)
    expect(payload.directory).toBe('.openmcp/lienzo/register.json')
  })

  test('sin actas aprobadas el resumen queda vacío', async () => {
    const root = await tempDir()
    await writeRegister(root, [note('acta-901-pendiente.md', pendingNote)])
    const payload = await getProjectNotesPayload(root)
    expect(payload.notes.length).toBe(1)
    expect(payload.brief).toBe('')
  })

  test('falla explícitamente si falta el registro canónico', async () => {
    const root = await tempDir()
    await expect(getProjectNotesPayload(root)).rejects.toThrow('has not been initialized')
  })

  test('el resumen nunca supera el tamaño máximo', async () => {
    const root = await tempDir()
    const lines = ['# Acta 902 - Larga', 'Fecha: 2026-10-22', 'Aprobación del usuario: APROBADA']
    for (let i = 0; i < 400; i++) {
      lines.push('- [C] línea comprobada número ' + i + ' con texto de relleno suficiente')
    }
    const longNote = note('acta-902-larga.md', lines.join('\n'))
    await writeRegister(root, [longNote])
    const payload = await getProjectNotesPayload(root)
    expect(payload.brief.length).toBeLessThanOrEqual(MAX_BRIEF_CHARS)
    expect(payload.brief).toContain('recortado')
  })
})

describe('getProjectNoteContent', () => {
  test('lee un acta del registro completa sin modificarla', async () => {
    const root = await tempDir()
    const text = '# Acta 900 - Completa\nAprobación del usuario: PENDIENTE\nContenido íntegro.'
    await writeRegister(root, [note('acta-900-completa.md', text)])

    const loaded = await getProjectNoteContent('acta-900-completa.md', root)

    expect(loaded?.text).toBe(text)
    expect(loaded?.summary.approval).toBe('pending')
    expect((await getProjectNoteContent('acta-900-no-existe.md', root))).toBeNull()
    await expect(getProjectNoteContent('..\\secret.txt', root)).rejects.toThrow('valid acta filename')
  })
})

describe('getProjectWorkspacePayload', () => {
  test('expone tareas, contexto, bloqueantes y actas desde una única fuente', async () => {
    const root = await tempDir()
    await mkdir(join(root, '.agents'), { recursive: true })
    await writeFile(join(root, '.agents', 'TAREAS.md'), [
      '## EN PROGRESO',
      '- [T-138] Integrar documentos al Canvas',
      '## PENDIENTES (tomar por orden)',
      '### [T-139] Vincular tarea con ejecuciones',
    ].join('\n'), 'utf8')
    await writeFile(join(root, '.agents', 'ESTADO.md'), [
      '# Estado',
      '## Estado actual',
      '- Orquestador conectado.',
      '## Histórico',
      '- Texto que no pertenece al estado actual.',
    ].join('\n'), 'utf8')
    await writeFile(join(root, '.agents', 'BLOQUEANTES.md'), [
      '# Bloqueantes',
      '## Activos',
      '- Falta confirmar el runtime.',
    ].join('\n'), 'utf8')
    await mkdir(join(root, '.openmcp', 'project-notes'), { recursive: true })
    await writeFile(join(root, '.openmcp', 'project-notes', 'acta-900-aprobada.md'), approvedNote, 'utf8')
    await migrateLegacyProjectDocuments(root)

    const payload = await getProjectWorkspacePayload(root)

    expect(payload.documents.plan.source).toBe('.openmcp/lienzo/register.json')
    expect(payload.components.some(component => component.id === 'project-plan')).toBe(true)
    expect(payload.documents.ideas).toMatchObject({
      source: '.openmcp/lienzo/register.json',
      available: true,
      records: [],
    })
    expect(payload.documents.plan.register).toMatchObject({
      needsReview: [
        { id: 'T-138', title: 'Integrar documentos al Canvas' },
        { id: 'T-139', title: 'Vincular tarea con ejecuciones' },
      ],
      records: [
        {
          id: 'T-138',
          title: 'Integrar documentos al Canvas',
          status: 'review',
          description: '',
          updatedBy: 'legacy-import',
        },
        {
          id: 'T-139',
          title: 'Vincular tarea con ejecuciones',
          status: 'review',
        },
      ],
    })
    expect(payload.documents.state).toMatchObject({
      source: '.openmcp/lienzo/register.json',
      available: true,
      summary: '- Orquestador conectado.',
    })
    expect(payload.documents.blockers.summary).toContain('por revisar')
    expect(payload.documents.blockers.records[0].title).toContain('Falta confirmar el runtime.')
    expect(payload.documents.notes.map(item => item.file)).toEqual(['acta-900-aprobada.md'])
    expect(payload.documents.state.summary).not.toContain('Histórico')
    await expect(readFile(join(root, '.agents', 'TAREAS.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('no hace fallback a los Markdown antiguos cuando falta el registro', async () => {
    const root = await tempDir()
    await mkdir(join(root, '.agents'), { recursive: true })
    const tasksPath = join(root, '.agents', 'TAREAS.md')
    await writeFile(tasksPath, '## PENDIENTES\n### [T-001] Original', 'utf8')
    await expect(getProjectWorkspacePayload(root)).rejects.toThrow('has not been initialized')
    expect(await readFile(tasksPath, 'utf8')).toContain('Original')
  })
})

describe('página y actas reales', () => {
  test('la página consume la API canónica y escapa el texto', () => {
    const html = projectPageHtml()
    expect(html).toContain('/api/workspace/canvas')
    expect(html).toContain('esc(n.title)')
  })

  test('lee actas del registro real del proyecto', async () => {
    const payload = await getProjectNotesPayload()
    expect(payload.notes.length).toBeGreaterThanOrEqual(5)
    expect(payload.notes.every(item => item.file.startsWith('acta-'))).toBe(true)
    expect(payload.briefChars).toBe(payload.brief.length)
  })

  test('el Canvas muestra estados de revisión y consume actas desde el registro', async () => {
    const html = await readFile(join(process.cwd(), 'src', 'services', 'webUI', 'workspace-canvas.html'), 'utf8')
    const projectDocs = await readFile(join(process.cwd(), 'src', 'services', 'webUI', 'projectDocs.js'), 'utf8')
    const workspaceCore = await readFile(join(process.cwd(), 'src', 'services', 'webUI', 'workspaceCore.js'), 'utf8')
    expect(html).toContain('data-project-document-view="plan"')
    expect(html).toContain('data-project-document-view="state"')
    expect(html).toContain('data-project-document-view="blockers"')
    expect(html).toContain('data-project-document-view="notes"')
    expect(html).toContain('id="project-task-form"')
    expect(html).toContain('id="project-task-filter"')
    expect(html).toContain('id="project-task-search"')
    expect(projectDocs).toContain("fetch('/api/workspace/canvas'")
    expect(projectDocs).toContain('/api/workspace/canvas/content?file=')
    expect(projectDocs).toContain("projectDocElement('pre', selectedProjectNoteContent.text)")
    expect(projectDocs).toContain('/api/workspace/canvas/tasks/status')
    expect(projectDocs).toContain('/api/workspace/canvas/tasks')
    expect(projectDocs).toContain('renderProjectTasks')
    expect(html).not.toContain('Los archivos originales siguen siendo la fuente de verdad')
    expect(html).toContain('sec-supervision')
    expect(workspaceCore).toContain('renderCanvasSupervision(canvasEntries)')
    const classicHtml = await readFile(join(process.cwd(), 'src', 'services', 'webUI', 'workspace.html'), 'utf8')
    expect(classicHtml).toContain('id="sec-supervision"')
    expect(workspaceCore).toContain('Ejecución: \'+entry.taskId')
  })
})
