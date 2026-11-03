import { beforeEach, describe, expect, test } from 'bun:test'
import { collaborationStore } from './CollaborationStore.js'

describe('CollaborationStore supervision records', () => {
  beforeEach(() => collaborationStore.clear())

  test('links an orchestrator evaluation to its execution and worker evidence', () => {
    const finding = collaborationStore.addFinding({
      taskId: 'task-42',
      workerId: 'worker-1',
      workerPlatform: 'test',
      topic: 'routing',
      finding: 'The request is routed to the selected worker.',
      confidence: 'alta',
      callId: 'call-1',
    })

    const evaluation = collaborationStore.addOrchestratorEvaluation({
      taskId: 'task-42',
      evaluation: 'The worker evidence confirms the route.',
      relatedFindings: [finding.id],
    })

    expect(evaluation).toMatchObject({
      type: 'orchestrator_evaluation',
      taskId: 'task-42',
      relatedFindings: [finding.id],
    })
    expect(collaborationStore.getTaskEntries('task-42')).toContainEqual(evaluation)
    expect(collaborationStore.getTaskEntries('another-task')).toEqual([])
  })

  test('keeps Sentinel observations independent unless an execution is supplied', () => {
    const observation = collaborationStore.addSentinelObservation({
      observation: 'Escaneo técnico: 2 instancias revisadas, 0 incidencias.',
      action: 'Escaneo solicitado explícitamente desde Workspace.',
    })

    expect(observation).toMatchObject({
      type: 'sentinel_observation',
      observation: 'Escaneo técnico: 2 instancias revisadas, 0 incidencias.',
    })
    expect(observation).not.toHaveProperty('taskId')
  })
})
