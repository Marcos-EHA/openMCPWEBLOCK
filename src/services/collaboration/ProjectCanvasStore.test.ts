import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addProjectCanvasTaskImage,
  createProjectCanvasBlocker,
  createProjectCanvasActa,
  createProjectCanvasIdea,
  createProjectCanvasReport,
  createProjectCanvasTask,
  getProjectCanvasRegisterPath,
  migrateLegacyProjectDocuments,
  readProjectCanvasRegister,
  readProjectCanvasTaskImage,
  setProjectCanvasActaApproval,
  updateProjectCanvasIdea,
  updateProjectCanvasTask,
  updateProjectCanvasBlocker,
  updateProjectCanvasReportVerification,
  updateProjectCanvasStateSection,
} from './ProjectCanvasStore.js'

const created: string[] = []

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'openmcp-canvas-'))
  created.push(root)
  return root
}

afterAll(async () => {
  for (const root of created) await rm(root, { recursive: true, force: true })
})

describe('migrateLegacyProjectDocuments', () => {
  test('migrates structured records, preserves acta text, and removes the old sources', async () => {
    const root = await tempRoot()
    const agents = join(root, '.agents')
    const notes = join(root, '.openmcp', 'project-notes')
    await mkdir(agents, { recursive: true })
    await mkdir(notes, { recursive: true })
    await writeFile(join(agents, 'TAREAS.md'), [
      '# Project tasks',
      '## EN PROGRESO',
      '- [T-140] Wire Canvas',
      '  Preserve the current execution context.',
      '## PENDIENTES (tomar por orden)',
      '- [T-141] Review imported work — confirm with the user.',
      '## COMPLETADAS RECIENTEMENTE',
      '- [x] [T-139] Finish store',
    ].join('\n'), 'utf8')
    await writeFile(join(agents, 'ESTADO.md'), [
      '# Project state',
      '## Estado actual',
      '- Canvas migration is active.',
      '## Quién trabajó último',
      '- Copilot.',
    ].join('\n'), 'utf8')
    await writeFile(join(agents, 'BLOQUEANTES.md'), [
      '# Blockers',
      '## Activos',
      '- Runtime validation pending.',
      '## Resueltos',
      '- Historical issue.',
    ].join('\n'), 'utf8')
    const acta = '# Acta 900\nFecha: 2026-10-21\nAprobación del usuario: PENDIENTE\n\nContenido íntegro.'
    await writeFile(join(notes, 'acta-900-migracion.md'), acta, 'utf8')

    const result = await migrateLegacyProjectDocuments(root)
    const register = await readProjectCanvasRegister(root)

    expect(result).toMatchObject({
      migrated: true,
      imported: { tasks: 3, blockers: 2, notes: 1 },
      removedSources: expect.arrayContaining([
        '.agents/TAREAS.md',
        '.agents/ESTADO.md',
        '.agents/BLOQUEANTES.md',
      ]),
    })
    expect(register.tasks).toMatchObject([
      { id: 'T-140', status: 'review', description: 'Preserve the current execution context.' },
      { id: 'T-141', status: 'review' },
      { id: 'T-139', status: 'completed' },
    ])
    expect(register.blockers.map(blocker => blocker.status)).toEqual(['review', 'resolved'])
    expect(register.state.sections[0]).toMatchObject({
      title: 'Estado actual',
      content: '- Canvas migration is active.',
    })
    expect(register.notes[0].content).toBe(acta)
    expect(await readFile(getProjectCanvasRegisterPath(root), 'utf8')).toContain('"schemaVersion": 1')
    await expect(readFile(join(agents, 'TAREAS.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(notes, 'acta-900-migracion.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('is idempotent and refuses to delete a legacy file changed after migration', async () => {
    const root = await tempRoot()
    await mkdir(join(root, '.agents'), { recursive: true })
    const legacyPath = join(root, '.agents', 'TAREAS.md')
    await writeFile(legacyPath, '## PENDIENTES\n- [T-001] Original', 'utf8')
    const first = await migrateLegacyProjectDocuments(root)
    const second = await migrateLegacyProjectDocuments(root)
    expect(first.migrated).toBe(true)
    expect(second.migrated).toBe(false)

    await writeFile(legacyPath, '## PENDIENTES\n- [T-001] Updated by another user', 'utf8')
    await expect(migrateLegacyProjectDocuments(root)).rejects.toThrow('changed since migration')
    expect(await readFile(legacyPath, 'utf8')).toContain('Updated by another user')
  })

  test('does not overwrite an existing unmarked Canvas register', async () => {
    const root = await tempRoot()
    const registerPath = getProjectCanvasRegisterPath(root)
    await mkdir(join(root, '.openmcp', 'lienzo'), { recursive: true })
    await writeFile(registerPath, JSON.stringify({
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      tasks: [],
      blockers: [],
      notes: [],
      state: { title: 'State', sections: [] },
    }), 'utf8')
    await mkdir(join(root, '.agents'), { recursive: true })
    const source = join(root, '.agents', 'TAREAS.md')
    await writeFile(source, '## PENDIENTES\n- [T-001] Preserve me', 'utf8')
    await expect(migrateLegacyProjectDocuments(root)).rejects.toThrow('without a legacy migration record')
    expect(await readFile(source, 'utf8')).toContain('Preserve me')
  })

  test('normalizes a BOM-prefixed Canvas register with legacy Markdown state', async () => {
    const root = await tempRoot()
    await mkdir(join(root, '.agents'), { recursive: true })
    await writeFile(join(root, '.agents', 'TAREAS.md'), '## PENDIENTES\n- [T-001] Seed', 'utf8')
    await migrateLegacyProjectDocuments(root)

    const registerPath = getProjectCanvasRegisterPath(root)
    const original = await readFile(registerPath, 'utf8')
    const legacy = JSON.parse(original) as Record<string, unknown>
    legacy.state = '# Project\n## Estado actual\nLegacy state content.'
    await writeFile(registerPath, `\uFEFF${JSON.stringify(legacy)}`, 'utf8')

    const normalized = await readProjectCanvasRegister(root)
    expect(normalized.tasks[0]?.id).toBe('T-001')
    expect(normalized.state.sections).toEqual([{
      title: 'Estado actual',
      content: '# Project\n## Estado actual\nLegacy state content.',
    }])
    const repeatedMigration = await migrateLegacyProjectDocuments(root)
    expect(repeatedMigration.migrated).toBe(false)
    await updateProjectCanvasStateSection('Estado actual', 'BOM handled.', 'test-agent', root)
    const updated = await readFile(registerPath, 'utf8')
    expect(updated.charCodeAt(0)).not.toBe(0xfeff)
    expect((await readProjectCanvasRegister(root)).state.sections[0]?.content).toBe('BOM handled.')
  })
})

describe('persistent Canvas tasks', () => {
  test('stores raster images as task attachments with safe project-local filenames', async () => {
    const root = await tempRoot()
    await mkdir(join(root, '.agents'), { recursive: true })
    await writeFile(join(root, '.agents', 'TAREAS.md'), '## PENDIENTES\n- [T-031] Add image', 'utf8')
    await migrateLegacyProjectDocuments(root)
    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

    const image = await addProjectCanvasTaskImage(
      'T-031',
      'C:\\Users\\private\\diagram.png',
      'image/png',
      'Workspace topology',
      data,
      'test-agent',
      root,
    )
    expect(image).toMatchObject({
      filename: 'diagram.png',
      mediaType: 'image/png',
      bytes: data.length,
      altText: 'Workspace topology',
      createdBy: 'test-agent',
    })

    expect(image.id).toMatch(/^[0-9a-f-]{36}$/)
    expect((await readProjectCanvasTaskImage('T-031', image.id, root)).data).toEqual(data)
    expect((await readProjectCanvasRegister(root)).tasks[0]?.images).toEqual([image])
    await expect(readProjectCanvasTaskImage('T-032', image.id, root)).rejects.toThrow('was not found')
    await expect(addProjectCanvasTaskImage(
      'T-031', 'bad.svg', 'image/svg+xml', 'SVG', data, 'test-agent', root,
    )).rejects.toThrow('JPEG, PNG, GIF, or WebP')
    await expect(addProjectCanvasTaskImage(
      'T-031', 'fake.png', 'image/png', 'Fake signature', Buffer.from('not an image'), 'test-agent', root,
    )).rejects.toThrow('does not match')
  })

  test('creates and updates task status in the canonical register', async () => {
    const root = await tempRoot()
    const dir = join(root, '.agents')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'TAREAS.md'), '## PENDIENTES\n- [T-027] Existing', 'utf8')
    await migrateLegacyProjectDocuments(root)

    const task = await createProjectCanvasTask('New task', 'Acceptance criteria', 'test-agent', root)
    expect(task).toMatchObject({ id: 'T-028', status: 'pending', updatedBy: 'test-agent' })
    const updated = await updateProjectCanvasTask(task.id, 'in_progress', 'test-agent', root)
    expect(updated.status).toBe('in_progress')
    await updateProjectCanvasStateSection('Estado actual', 'Migration verified.', 'test-agent', root)
    const blocker = await createProjectCanvasBlocker('Runtime check', 'Needs user confirmation.', 'test-agent', root)
    expect(blocker).toMatchObject({ id: 'B-001', status: 'review' })
    await updateProjectCanvasBlocker(blocker.id, 'active', 'test-agent', root)
    const register = await readProjectCanvasRegister(root)
    expect(register.tasks.at(-1)?.status).toBe('in_progress')
    expect(register.state.sections[0]).toMatchObject({ title: 'Estado actual', content: 'Migration verified.' })
    expect(register.blockers[0]).toMatchObject({ id: 'B-001', status: 'active' })

    const concurrent = await Promise.all([
      createProjectCanvasTask('Parallel task A', 'Description A', 'test-agent', root),
      createProjectCanvasTask('Parallel task B', 'Description B', 'test-agent', root),
    ])
    expect(new Set(concurrent.map(item => item.id)).size).toBe(2)
    expect((await readProjectCanvasRegister(root)).tasks).toHaveLength(4)
  })

  test('creates actas as pending and requires explicit approval to promote them', async () => {
    const root = await tempRoot()
    await mkdir(join(root, '.agents'), { recursive: true })
    await writeFile(join(root, '.agents', 'TAREAS.md'), '## COMPLETADAS\n- [x] [T-001] Seed', 'utf8')
    await migrateLegacyProjectDocuments(root)

    const createdActa = await createProjectCanvasActa(
      'Prueba de decisión',
      '## Evidencia\n- [C] Hecho corroborado.',
      'test-agent',
      root,
    )
    expect(createdActa).toMatchObject({
      file: 'acta-001-prueba-de-decision.md',
      approval: 'pending',
      createdBy: 'test-agent',
    })
    await expect(setProjectCanvasActaApproval(createdActa.file, 'approved', false, root))
      .rejects.toThrow('explicit user approval')
    const approved = await setProjectCanvasActaApproval(createdActa.file, 'approved', true, root)
    expect(approved.approval).toBe('approved')
    expect(approved.content).toContain('Aprobación del usuario: APROBADA')
  })

  test('stores Workspace component reports as reviewable canonical Canvas blockers', async () => {
    const root = await tempRoot()
    await mkdir(join(root, '.agents'), { recursive: true })
    await writeFile(join(root, '.agents', 'TAREAS.md'), '## COMPLETADAS\n- [x] [T-001] Seed', 'utf8')
    await migrateLegacyProjectDocuments(root)

    const report = await createProjectCanvasReport(
      'Elemento «mensaje de Conversación (ide, elemento 2)» dentro del componente «Conversación»',
      'El mensaje visible no coincide con la respuesta reflejada.',
      'Workspace UI',
      root,
    )

    expect(report).toMatchObject({
      id: 'B-001',
      title: 'Reporte del Workspace',
      description: 'El mensaje visible no coincide con la respuesta reflejada.',
      status: 'review',
      origin: 'workspace-report',
      target: 'Elemento «mensaje de Conversación (ide, elemento 2)» dentro del componente «Conversación»',
      updatedBy: 'Workspace UI',
    })
    expect((await readProjectCanvasRegister(root)).blockers).toContainEqual(report)

    const verifiedReport = await updateProjectCanvasReportVerification(report.id, {
      status: 'passed',
      verifiedAt: '2026-01-02T03:04:05.000Z',
      checks: [{
        id: 'report-persistence',
        status: 'passed',
        source: 'workspace-runtime',
        summary: 'El reporte está en el registro persistente.',
      }],
      sentinel: {
        status: 'reviewed',
        model: 'Gemini configured',
        summary: 'La evidencia revisada corresponde al registro guardado.',
      },
    }, 'Sentinel', root)
    expect((await readProjectCanvasRegister(root)).blockers).toContainEqual(verifiedReport)

    const componentReport = await createProjectCanvasReport(
      'Componente «Conexiones MCP del Workspace»',
      'El adaptador no aparece en VS Code.',
      'Workspace MCP agent',
      root,
      'workspace-mcp-connections',
    )
    expect(componentReport).toMatchObject({
      status: 'review',
      origin: 'workspace-report',
      componentId: 'workspace-mcp-connections',
    })
    await expect(createProjectCanvasReport(
      'Unknown',
      'Invalid component.',
      'Workspace MCP agent',
      root,
      'not-a-component',
    )).rejects.toThrow('Unknown Workspace component')
  })
})

describe('persistent Canvas ideas', () => {
  test('preserves the user idea while storing an independent evaluation and linked components', async () => {
    const root = await tempRoot()
    await mkdir(join(root, '.agents'), { recursive: true })
    await writeFile(join(root, '.agents', 'TAREAS.md'), '## PENDIENTES\n- [T-001] Seed', 'utf8')
    await migrateLegacyProjectDocuments(root)

    const idea = await createProjectCanvasIdea(
      'Organizar colaboración multi-instancia',
      'Usar el Lienzo como mapa editable para relacionar ideas con componentes y permitir evaluaciones por MCP.',
      ['project-plan', 'workspace-instances'],
      'user',
      root,
    )
    const evaluated = await updateProjectCanvasIdea(idea.id, {
      assessment: 'La orquestación puede comenzar desde el Plan y consultar workers disponibles.',
      status: 'evaluating',
    }, 'MCP agent', root)

    expect(idea).toMatchObject({
      id: 'I-001',
      status: 'captured',
      componentIds: ['project-plan', 'workspace-instances'],
      assessment: '',
    })
    expect(evaluated).toMatchObject({
      title: idea.title,
      description: idea.description,
      status: 'evaluating',
      assessment: 'La orquestación puede comenzar desde el Plan y consultar workers disponibles.',
      assessedBy: 'MCP agent',
    })
    expect((await readProjectCanvasRegister(root)).ideas).toEqual([evaluated])
  })

  test('rejects unknown and duplicate component links without changing the saved idea', async () => {
    const root = await tempRoot()
    await mkdir(join(root, '.agents'), { recursive: true })
    await writeFile(join(root, '.agents', 'TAREAS.md'), '## PENDIENTES\n- [T-001] Seed', 'utf8')
    await migrateLegacyProjectDocuments(root)
    const idea = await createProjectCanvasIdea('Idea válida', 'Contexto', [], 'user', root)

    await expect(createProjectCanvasIdea('Bad link', 'Context', ['missing-component'], 'user', root))
      .rejects.toThrow('Unknown Workspace component')
    await expect(updateProjectCanvasIdea(idea.id, {
      componentIds: ['project-plan', 'project-plan'],
    }, 'user', root)).rejects.toThrow('cannot link the same')
    expect((await readProjectCanvasRegister(root)).ideas).toEqual([idea])
  })
})
