import { afterEach, describe, expect, test } from 'bun:test'
import {
  createWorkerCollaborationCapability,
  getCollaborationTools,
  revokeWorkerCollaborationCapability,
} from './CollaborationTools.js'
import { collaborationStore } from './CollaborationStore.js'
import { executeToolCall } from '../webRelay/WebToolBridge.js'

function findTool(name: string) {
  const tool = getCollaborationTools().find(candidate => candidate.name === name)
  if (!tool) throw new Error(`Missing collaboration tool "${name}".`)
  return tool
}

describe('CollaborationTools', () => {
  afterEach(() => collaborationStore.clear())

  test('binds a coordinated finding to backend worker identity and execution', async () => {
    const token = createWorkerCollaborationCapability({
      workerId: 'worker-assigned-by-server',
      workerPlatform: 'gemini',
      taskId: 'execution-current',
    })

    try {
      await findTool('report_finding').execute({
        worker_token: token,
        worker_id: 'worker-forged-by-model',
        worker_platform: 'forged-platform',
        topic: 'verificación',
        finding: 'Se encontró evidencia dentro de los archivos pertinentes.',
        confidence: 'alta',
      })

      expect(collaborationStore.getFindings('execution-current')).toMatchObject([{
        workerId: 'worker-assigned-by-server',
        workerPlatform: 'gemini',
        taskId: 'execution-current',
        topic: 'verificación',
      }])
      expect(collaborationStore.getFindings('other-execution')).toHaveLength(0)
    } finally {
      revokeWorkerCollaborationCapability(token)
    }

    await expect(findTool('report_finding').execute({
      worker_token: token,
      topic: 'tardío',
      finding: 'No debe registrarse',
      confidence: 'alta',
    })).rejects.toThrow('invalid or expired')
    expect(collaborationStore.getFindings('execution-current')).toHaveLength(1)
  })

  test('rejects collaboration reports without a token or complete legacy identity', async () => {
    await expect(findTool('flag_issue').execute({
      description: 'No worker identity',
      severity: 'alta',
    })).rejects.toThrow('Provide worker_token')
    expect(collaborationStore.getOpenIssues()).toHaveLength(0)
  })

  test('fulfills requests only from evidence in the same execution', async () => {
    const currentFindingToken = createWorkerCollaborationCapability({
      workerId: 'worker-evidence',
      workerPlatform: 'chatgpt',
      taskId: 'execution-current',
    })
    const unrelatedFindingToken = createWorkerCollaborationCapability({
      workerId: 'worker-unrelated',
      workerPlatform: 'claude',
      taskId: 'execution-other',
    })
    const requestingWorkerToken = createWorkerCollaborationCapability({
      workerId: 'worker-requesting',
      workerPlatform: 'gemini',
      taskId: 'execution-current',
    })

    try {
      await findTool('report_finding').execute({
        worker_token: currentFindingToken,
        topic: 'API',
        finding: 'La tarea usa una API local con una ruta de estado.',
        confidence: 'alta',
      })
      await findTool('report_finding').execute({
        worker_token: unrelatedFindingToken,
        topic: 'API',
        finding: 'Hallazgo privado de otra ejecución.',
        confidence: 'alta',
      })

      const result = JSON.parse(await findTool('request_info').execute({
        worker_token: requestingWorkerToken,
        worker_id: 'spoofed-requester',
        need: 'API',
        reason: 'Necesito conocer la integración encontrada por la dependencia.',
      }))

      expect(result).toMatchObject({ status: 'fulfilled' })
      expect(result.data).toHaveLength(1)
      expect(result.data[0]).toMatchObject({ from_worker: 'worker-evidence', platform: 'chatgpt' })
      expect(JSON.stringify(result)).not.toContain('Hallazgo privado de otra ejecución')
      expect(collaborationStore.getTaskEntries('execution-current')).toHaveLength(2)
      expect(collaborationStore.getTaskEntries('execution-other')).toHaveLength(1)
    } finally {
      revokeWorkerCollaborationCapability(currentFindingToken)
      revokeWorkerCollaborationCapability(unrelatedFindingToken)
      revokeWorkerCollaborationCapability(requestingWorkerToken)
    }
  })

  test('executes collaboration SimpleTools through the Web Relay tool bridge', async () => {
    const token = createWorkerCollaborationCapability({
      workerId: 'relay-worker',
      workerPlatform: 'chatgpt',
      taskId: 'execution-cdp',
    })

    try {
      const result = await executeToolCall({
        id: 'finding-call',
        name: 'report_finding',
        input: {
          worker_token: token,
          topic: 'CDP',
          finding: 'El puente del navegador puede ejecutar la herramienta del Lienzo.',
          confidence: 'media',
        },
      }, getCollaborationTools(), 'relay-worker-instance')

      expect(result.isError).toBe(false)
      expect(JSON.parse(result.output).success).toBe(true)
      expect(collaborationStore.getFindings('execution-cdp')).toHaveLength(1)
    } finally {
      revokeWorkerCollaborationCapability(token)
    }
  })

  test('does not calculate convergence across different executions', () => {
    collaborationStore.addFinding({
      taskId: 'execution-one',
      workerId: 'worker-one',
      workerPlatform: 'chatgpt',
      topic: 'entrypoints',
      finding: 'One entrypoint exists.',
      confidence: 'alta',
      callId: 'one',
    })
    collaborationStore.addFinding({
      taskId: 'execution-two',
      workerId: 'worker-two',
      workerPlatform: 'gemini',
      topic: 'entrypoints',
      finding: 'A separate entrypoint was found.',
      confidence: 'alta',
      callId: 'two',
    })

    expect(collaborationStore.getConvergence()).toHaveLength(0)
    expect(collaborationStore.getDivergence()).toHaveLength(0)
  })
})
