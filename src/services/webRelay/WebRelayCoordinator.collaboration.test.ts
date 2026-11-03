import { describe, expect, mock, test } from 'bun:test'
import type { AgentState } from './orchestration/types.js'
import { getCollaborationTools } from '../collaboration/CollaborationTools.js'
import { collaborationStore } from '../collaboration/CollaborationStore.js'

mock.module('./WorkspaceContextJournal.js', () => ({
  getWorkspaceContextInstruction: () => '',
  workspaceContextJournal: {
    getGeneration: () => 0,
    record: () => true,
  },
}))
mock.module('./ApiOrchestratorBrain.js', () => ({
  API_ORCHESTRATOR_AGENT_ID: 'orchestrator-api',
  generateApiOrchestratorResponse: async () => {
    throw new Error('The test uses a Web coordinator.')
  },
}))

const { runCoordinatedWebTask } = await import('./WebRelayCoordinator.js')

const agents: AgentState[] = [
  {
    agentId: 'relay-primary',
    platformId: 'chatgpt',
    role: 'primary',
    sessionMode: 'clean',
    instanceId: 'instance-primary',
    status: 'ready',
    activeExecutions: 0,
    unknownExecutions: 0,
    createdAt: 1,
  },
  {
    agentId: 'relay-worker',
    platformId: 'chatgpt',
    role: 'worker',
    sessionMode: 'clean',
    instanceId: 'instance-worker',
    status: 'ready',
    activeExecutions: 0,
    unknownExecutions: 0,
    createdAt: 2,
  },
  {
    agentId: 'relay-worker-dependent',
    platformId: 'chatgpt',
    role: 'worker',
    sessionMode: 'clean',
    instanceId: 'instance-worker-dependent',
    status: 'ready',
    activeExecutions: 0,
    unknownExecutions: 0,
    createdAt: 3,
  },
]

describe('Web Relay collaboration canvas flow', () => {
  test('scopes worker reports to the execution and supplies only its evidence to review', async () => {
    collaborationStore.clear()
    collaborationStore.addFinding({
      taskId: 'unrelated-execution',
      workerId: 'old-worker',
      workerPlatform: 'claude',
      topic: 'secret-topic',
      finding: 'This belongs to another run.',
      confidence: 'alta',
      callId: 'old-call',
    })

    const workerTool = getCollaborationTools().find(tool => tool.name === 'report_finding')!
    const requestTool = getCollaborationTools().find(tool => tool.name === 'request_info')!
    const issueTool = getCollaborationTools().find(tool => tool.name === 'flag_issue')!
    let dispatchedTaskId = ''
    let expiredCapability = ''
    const result = await runCoordinatedWebTask({
      prompt: 'Verifica la integración y deja evidencia útil.',
      platformId: 'chatgpt',
      agents,
      sendPrompt: async (prompt, _platform, agentId, options) => {
        if (agentId === 'relay-primary' && prompt.includes('WORKERS DISPONIBLES')) {
          return JSON.stringify({
            tasks: [{
              agentId: 'relay-worker',
              objective: 'Verificar la integración.',
              instructions: 'Inspecciona los archivos pertinentes y reporta evidencia.',
              expectedResult: 'Un hallazgo verificable.',
              constraints: [],
              references: [],
              dependsOn: [],
            }, {
              agentId: 'relay-worker-dependent',
              objective: 'Usar la evidencia de la dependencia.',
              instructions: 'Comprueba la evidencia compartida en el Lienzo.',
              expectedResult: 'Confirmación de la evidencia recibida.',
              constraints: [],
              references: [],
              dependsOn: ['relay-worker'],
            }],
          })
        }

        if (agentId === 'relay-worker') {
          const capability = options?.collaborationCapability
          expect(capability).toBeString()
          expect(prompt).toContain(`worker_token: ${capability}`)
          expiredCapability = capability!
          const taskEntries = collaborationStore.getAll().filter(entry =>
            'taskId' in entry && entry.taskId !== 'unrelated-execution',
          )
          expect(taskEntries).toHaveLength(0)

          await workerTool.execute({
            worker_token: capability,
            worker_id: 'model-claimed-worker',
            worker_platform: 'model-claimed-platform',
            topic: 'integración',
            finding: 'La ruta de coordinación registra evidencia en el Lienzo.',
            confidence: 'alta',
            sources: 1,
          })
          await requestTool.execute({
            worker_token: capability,
            need: 'detalle pendiente sin hallazgo',
            reason: 'Necesito una evidencia que todavía no está en el lienzo.',
          })
          await issueTool.execute({
            worker_token: capability,
            description: 'El entorno de prueba no ofrece una instancia autenticada.',
            severity: 'media',
          })
          const finding = collaborationStore.getFindings().find(item => item.topic === 'integración')
          expect(finding).toBeDefined()
          expect(finding).toMatchObject({
            workerId: 'relay-worker',
            workerPlatform: 'chatgpt',
          })
          dispatchedTaskId = finding!.taskId!
          return 'La integración fue verificada.'
        }

        if (agentId === 'relay-worker-dependent') {
          const capability = options?.collaborationCapability
          expect(capability).toBeString()
          expect(prompt).toContain('HALLAZGOS DEL LIENZO DE TUS DEPENDENCIAS')
          expect(prompt).toContain('La ruta de coordinación registra evidencia')
          const request = JSON.parse(await requestTool.execute({
            worker_token: capability,
            need: 'integración',
            reason: 'Necesito verificar el hallazgo de mi dependencia.',
          }))
          expect(request).toMatchObject({
            status: 'fulfilled',
            data: [{
              from_worker: 'relay-worker',
              finding: 'La ruta de coordinación registra evidencia en el Lienzo.',
            }],
          })
          return 'La evidencia de la dependencia fue recibida.'
        }

        if (prompt.includes('EVIDENCIA Y SOLICITUDES DEL LIENZO')) {
          expect(prompt).toContain('La ruta de coordinación registra evidencia')
          expect(prompt).toContain('detalle pendiente sin hallazgo')
          expect(prompt).toContain('instancia autenticada')
          expect(prompt).not.toContain('This belongs to another run.')
          return 'Revisión final del Lienzo.'
        }
        throw new Error(`Unexpected prompt for ${agentId}`)
      },
    })

    expect(result.reviewResponse).toBe('Revisión final del Lienzo.')
    expect(dispatchedTaskId).not.toBe('')
    expect(collaborationStore.getFindings(dispatchedTaskId)).toMatchObject([{
      workerId: 'relay-worker',
      taskId: dispatchedTaskId,
    }])
    await expect(workerTool.execute({
      worker_token: expiredCapability,
      topic: 'fuera de ejecución',
      finding: 'No se debe guardar después del cierre.',
      confidence: 'alta',
    })).rejects.toThrow('invalid or expired')
    collaborationStore.clear()
  })
})
