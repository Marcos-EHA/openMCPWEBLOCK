import { describe, expect, mock, test } from 'bun:test'
import type { AgentState } from './orchestration/types.js'
import { sharedActivityJournal } from '../observability/SharedActivityJournal.js'

mock.module('./ApiOrchestratorBrain.js', () => ({
  API_ORCHESTRATOR_AGENT_ID: 'orchestrator-api',
  generateApiOrchestratorResponse: async () => {
    throw new Error('Los tests deben inyectar explícitamente la respuesta del cerebro API.')
  },
}))

const { runCoordinatedWebTask } = await import('./WebRelayCoordinator.js')
type WebRelayCoordinatorEvent = import('./WebRelayCoordinator.js').WebRelayCoordinatorEvent
const { WebPromptDeliveryUnconfirmedError } = await import('./WebPromptDelivery.js')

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
    agentId: 'relay-worker-2',
    platformId: 'chatgpt',
    role: 'worker-2',
    sessionMode: 'clean',
    instanceId: 'instance-worker-2',
    status: 'ready',
    activeExecutions: 0,
    unknownExecutions: 0,
    createdAt: 2,
  },
  {
    agentId: 'manual-user',
    platformId: 'chatgpt',
    role: 'manual-user-1',
    sessionMode: 'clean',
    instanceId: 'instance-manual',
    status: 'ready',
    activeExecutions: 0,
    unknownExecutions: 0,
    createdAt: 3,
  },
]

describe('runCoordinatedWebTask', () => {
  test('assigns tasks to authenticated Master workers on their own platform', async () => {
    const masterWorker: AgentState = {
      agentId: 'master-session:claude-worker',
      platformId: 'claude',
      role: 'worker-master-claude-worker',
      sessionMode: 'authenticated',
      masterSessionSourceId: 'claude-worker',
      instanceId: 'master-session:claude-worker',
      status: 'ready',
      activeExecutions: 0,
      unknownExecutions: 0,
      createdAt: 4,
    }
    const calls: Array<{ agentId: string; platformId: string }> = []
    const result = await runCoordinatedWebTask({
      prompt: 'Compara el comportamiento en dos plataformas',
      platformId: 'chatgpt',
      agents: [agents[0]!, masterWorker],
      allowCrossPlatformAgents: true,
      onEvent: () => {},
      sendPrompt: async (prompt, platformId, agentId) => {
        calls.push({ agentId, platformId })
        if (agentId === 'relay-primary' && calls.length === 1) {
          return JSON.stringify({
            tasks: [{
              agentId: 'master-session:claude-worker',
              prompt: 'Analiza el comportamiento en Claude.',
            }],
          })
        }
        return prompt.includes('TAREA DEL USUARIO')
          ? 'Plan enviado'
          : prompt.includes('RESULTADOS DE LOS WORKERS')
            ? 'Revisión final'
            : 'Resultado desde Claude'
      },
    })

    expect(result.workerResponses).toMatchObject([{
      agentId: 'master-session:claude-worker',
      response: 'Resultado desde Claude',
    }])
    expect(calls.map(call => [call.agentId, call.platformId])).toEqual([
      ['relay-primary', 'chatgpt'],
      ['master-session:claude-worker', 'claude'],
      ['relay-primary', 'chatgpt'],
    ])
  })

  test('routes a selected Master worker directly through its registered Master source', async () => {
    const masterWorker: AgentState = {
      agentId: 'master-session:claude-worker',
      platformId: 'claude',
      role: 'worker-master-claude-worker',
      sessionMode: 'authenticated',
      masterSessionSourceId: 'claude-worker',
      instanceId: 'master-session:claude-worker',
      status: 'ready',
      activeExecutions: 0,
      unknownExecutions: 0,
      createdAt: 5,
    }
    const calls: string[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Inspecciona esta parte',
      platformId: 'chatgpt',
      agents: [masterWorker],
      directAgentId: masterWorker.agentId,
      allowCrossPlatformAgents: true,
      sendPrompt: async (prompt, platformId, agentId) => {
        calls.push(`${platformId}:${agentId}:${prompt}`)
        return 'Respuesta Master'
      },
    })

    expect(result.directResponse).toBe('Respuesta Master')
    expect(calls).toEqual([
      'claude:master-session:claude-worker:Inspecciona esta parte',
    ])
  })

  test('uses the primary as coordinator, assigns a distinct task, and asks it to review worker output', async () => {
    const calls: Array<{ agentId: string; prompt: string }> = []
    const events: WebRelayCoordinatorEvent[] = []
    const beforeSequence = sharedActivityJournal.latestSequence
    const result = await runCoordinatedWebTask({
      prompt: 'Investiga la arquitectura',
      platformId: 'chatgpt',
      agents,
      onEvent: event => events.push(event),
      sendPrompt: async (prompt, _platformId, agentId) => {
        calls.push({ agentId, prompt })
        if (calls.length === 1) {
          return JSON.stringify({
            tasks: [{ agentId: 'relay-worker-2', prompt: 'Revisa los puntos de entrada.' }],
          })
        }
        if (agentId === 'relay-worker-2') return 'Encontré dos entrypoints.'
        return 'El avance confirma dos entrypoints.'
      },
    })

    expect(result.coordinatorId).toBe('relay-primary')
    expect(result.workerResponses).toEqual([
      {
        agentId: 'relay-worker-2',
        task: 'Revisa los puntos de entrada.',
        response: 'Encontré dos entrypoints.',
      },
    ])
    expect(result.reviewResponse).toBe('El avance confirma dos entrypoints.')
    expect(calls.map(call => call.agentId)).toEqual([
      'relay-primary',
      'relay-worker-2',
      'relay-primary',
    ])
    expect(events.filter(event => event.type === 'agent-ready').slice(0, 2)).toEqual([
      { type: 'agent-ready', agentId: 'relay-primary', role: 'coordinador' },
      { type: 'agent-ready', agentId: 'relay-worker-2', role: 'worker' },
    ])
    expect(events).toContainEqual(expect.objectContaining({
      type: 'worker-started',
      agentId: 'relay-worker-2',
    }))
    expect(events).toContainEqual(expect.objectContaining({
      type: 'worker-response',
      agentId: 'relay-worker-2',
    }))
    const activity = sharedActivityJournal.read({
      afterSequence: beforeSequence,
      agentIds: ['relay-worker-2'],
      sources: ['coordinator'],
    }).events
    expect(activity.map(event => event.event)).toContain('coordinator:worker-started')
    expect(activity.some(event => event.details?.responseLength === 'Encontré dos entrypoints.'.length)).toBe(true)
    expect(JSON.stringify(activity)).not.toContain('Encontré dos entrypoints.')
  })

  test('sends workers only a structured, task-specific packet and user-provided references', async () => {
    const userRequest = 'Inspecciona src/services/Widget.ts y resume su validación.'
    const calls: Array<{ agentId: string; prompt: string }> = []
    const result = await runCoordinatedWebTask({
      prompt: userRequest,
      platformId: 'chatgpt',
      agents,
      sendPrompt: async (prompt, _platformId, agentId) => {
        calls.push({ agentId, prompt })
        if (agentId === agents[0]!.agentId) {
          expect(prompt).toContain('"expectedResult"')
          expect(prompt).toContain('"references"')
          return JSON.stringify({
            tasks: [{
              agentId: 'relay-worker-2',
              objective: 'Verificar la validación de Widget.',
              instructions: 'Lee el archivo indicado y describe las comprobaciones.',
              expectedResult: 'Lista breve de validaciones con evidencia observada.',
              constraints: ['No edites archivos.'],
              references: ['src/services/Widget.ts'],
            }],
          })
        }
        return 'Se observaron dos validaciones.'
      },
    })

    const workerPrompt = calls.find(call => call.agentId === 'relay-worker-2')?.prompt ?? ''
    expect(workerPrompt).toContain('OBJETIVO: Verificar la validación de Widget.')
    expect(workerPrompt).toContain('INSTRUCCIONES: Lee el archivo indicado y describe las comprobaciones.')
    expect(workerPrompt).toContain('RESULTADO ESPERADO: Lista breve de validaciones')
    expect(workerPrompt).toContain('- No edites archivos.')
    expect(workerPrompt).toContain('- src/services/Widget.ts')
    expect(workerPrompt).toContain('No busques ni leas otras conversaciones o historiales')
    expect(workerPrompt).not.toContain(userRequest)
    expect(result.workerResponses[0]).toMatchObject({
      task: 'Verificar la validación de Widget.',
      response: 'Se observaron dos validaciones.',
    })
  })

  test('rejects a coordinator-invented reference before dispatching any worker', async () => {
    const calls: string[] = []
    await expect(runCoordinatedWebTask({
      prompt: 'Analiza el flujo de carga.',
      platformId: 'chatgpt',
      agents,
      sendPrompt: async (_prompt, _platformId, agentId) => {
        calls.push(agentId)
        return JSON.stringify({
          tasks: [{
            agentId: 'relay-worker-2',
            objective: 'Analizar la carga.',
            instructions: 'Inspecciona una ruta.',
            expectedResult: 'Resumen de hallazgos.',
            constraints: [],
            references: ['src/secret-not-mentioned.ts'],
          }],
        })
      },
    })).rejects.toThrow('referencias exactas proporcionadas por el usuario')
    expect(calls).toEqual(['relay-primary'])
  })

  test('uses the selected secondary coordinator and excludes every coordinator candidate from workers', async () => {
    const secondary: AgentState = {
      ...agents[0]!, agentId: 'relay-orchestrator-2',
      role: 'orchestrator-2', instanceId: 'instance-orchestrator-2',
    }
    const calls: Array<{ agentId: string; prompt: string }> = []
    const beforeSequence = sharedActivityJournal.latestSequence
    const workerResponse = 'Worker found two entrypoints.'
    const result = await runCoordinatedWebTask({
      prompt: 'Investiga la arquitectura', platformId: 'chatgpt',
      agents: [...agents, secondary], coordinatorAgentId: secondary.agentId,
      sendPrompt: async (prompt, _platformId, agentId) => {
        calls.push({ agentId, prompt })
        if (calls.length === 1) return JSON.stringify({
          tasks: [{ agentId: 'relay-worker-2', prompt: 'Revisa los puntos de entrada.' }],
        })
        return agentId === 'relay-worker-2' ? workerResponse : 'Review complete'
      },
    })
    expect(result.coordinatorId).toBe(secondary.agentId)
    expect(result.workerResponses.map(response => response.agentId)).toEqual(['relay-worker-2'])
    expect(calls.map(call => call.agentId)).toEqual([secondary.agentId, 'relay-worker-2', secondary.agentId])
    expect(calls[0]?.prompt).toContain('No tienes acceso a herramientas')
    expect(calls[0]?.prompt).not.toContain('openmcp_read_activity')
    expect(calls[0]?.prompt).not.toContain('openmcp_watch_activity')
    const activity = sharedActivityJournal.read({
      afterSequence: beforeSequence, agentIds: ['relay-worker-2'], sources: ['coordinator'],
    }).events
    expect(activity.some(event => event.details?.responseLength === workerResponse.length)).toBe(true)
    expect(JSON.stringify(activity)).not.toContain(workerResponse)
  })

  test('does not send a malformed or incomplete plan to workers', async () => {
    const calls: string[] = []
    await expect(runCoordinatedWebTask({
      prompt: 'Revisa el proyecto',
      platformId: 'chatgpt',
      agents,
      sendPrompt: async (_prompt, _platformId, agentId) => {
        calls.push(agentId)
        return '{"tasks":[]}'
      },
    })).rejects.toThrow('no asignó una tarea a cada worker')
    expect(calls).toEqual(['relay-primary'])
  })

  test('keeps going after a worker failure and returns an explicit partial outcome', async () => {
    const calls: string[] = []
    const events: WebRelayCoordinatorEvent[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Compara dos módulos',
      platformId: 'chatgpt',
      agents,
      onEvent: event => events.push(event),
      sendPrompt: async (_prompt, _platformId, agentId) => {
        calls.push(agentId)
        if (calls.length === 1) {
          return JSON.stringify({
            tasks: [{ agentId: 'relay-worker-2', prompt: 'Compara los módulos.' }],
          })
        }
        if (agentId === 'relay-worker-2') throw new Error('La instancia se desconectó')
        return 'La tarea del worker falló; vuelve a conectarla antes de continuar.'
      },
    })

    expect(calls).toEqual(['relay-primary', 'relay-worker-2', 'relay-primary'])
    expect(result.workerResponses[0]?.error).toContain('se desconectó')
    expect(result.reviewResponse).toContain('falló')
    expect(events.some(event => event.type === 'worker-error')).toBe(true)
    expect(events.some(event => event.type === 'review-response')).toBe(true)
  })

  test('runs independent worker tasks in parallel but never exceeds the concurrency limit', async () => {
    const workers = Array.from({ length: 4 }, (_, index) => ({
      ...agents[1]!,
      agentId: `worker-${index + 1}`,
      role: `worker-${index + 1}`,
      instanceId: `instance-worker-${index + 1}`,
    }))
    let activeWorkers = 0
    let maximumActiveWorkers = 0
    let coordinatorCalls = 0
    const result = await runCoordinatedWebTask({
      prompt: 'Investiga cuatro áreas independientes',
      platformId: 'chatgpt',
      agents: [agents[0]!, ...workers],
      sendPrompt: async (_prompt, _platformId, agentId) => {
        if (agentId === agents[0]!.agentId) {
          coordinatorCalls++
          if (coordinatorCalls > 1) return 'Revisión final'
          return JSON.stringify({
            tasks: workers.map(worker => ({ agentId: worker.agentId, prompt: `Analiza ${worker.agentId}` })),
          })
        }
        activeWorkers++
        maximumActiveWorkers = Math.max(maximumActiveWorkers, activeWorkers)
        await new Promise(resolve => setTimeout(resolve, 15))
        activeWorkers--
        return `Resultado de ${agentId}`
      },
    })

    expect(maximumActiveWorkers).toBe(3)
    expect(result.workerResponses).toHaveLength(4)
    expect(result.workerResponses.every(worker => worker.response?.startsWith('Resultado de '))).toBe(true)
  })

  test('waits for dependencies while allowing unrelated tasks to proceed', async () => {
    const workerA = { ...agents[1]!, agentId: 'worker-a', role: 'worker-a', instanceId: 'instance-a' }
    const workerB = { ...agents[1]!, agentId: 'worker-b', role: 'worker-b', instanceId: 'instance-b' }
    const workerC = { ...agents[1]!, agentId: 'worker-c', role: 'worker-c', instanceId: 'instance-c' }
    const events: WebRelayCoordinatorEvent[] = []
    let dependentPrompt = ''
    let coordinatorCalls = 0
    const result = await runCoordinatedWebTask({
      prompt: 'Completa tareas con una dependencia',
      platformId: 'chatgpt',
      agents: [agents[0]!, workerA, workerB, workerC],
      onEvent: event => events.push(event),
      sendPrompt: async (_prompt, _platformId, agentId) => {
        if (agentId === agents[0]!.agentId) {
          coordinatorCalls++
          if (coordinatorCalls > 1) return 'Revisión final'
          return JSON.stringify({
            tasks: [
              { agentId: workerA.agentId, prompt: 'Prepara la base.' },
              { agentId: workerB.agentId, prompt: 'Usa la base.', dependsOn: [workerA.agentId] },
              { agentId: workerC.agentId, prompt: 'Investiga en paralelo.' },
            ],
          })
        }
        if (agentId === workerB.agentId) dependentPrompt = _prompt
        return `Respuesta ${agentId}`
      },
    })

    const eventOrder = events.map(event => `${event.type}:${event.agentId}`)
    expect(eventOrder.indexOf(`worker-started:${workerB.agentId}`))
      .toBeGreaterThan(eventOrder.indexOf(`worker-response:${workerA.agentId}`))
    expect(eventOrder.indexOf(`worker-started:${workerC.agentId}`))
      .toBeLessThan(eventOrder.indexOf(`worker-response:${workerA.agentId}`))
    expect(dependentPrompt).toContain(`--- ${workerA.agentId} ---\nRespuesta ${workerA.agentId}`)
    expect(result.workerResponses.find(worker => worker.agentId === workerB.agentId)?.dependsOn)
      .toEqual([workerA.agentId])
  })

  test('does not run dependent work after its prerequisite fails and preserves independent results', async () => {
    const workerA = { ...agents[1]!, agentId: 'worker-fails', role: 'worker-a', instanceId: 'instance-a' }
    const workerB = { ...agents[1]!, agentId: 'worker-dependent', role: 'worker-b', instanceId: 'instance-b' }
    const workerC = { ...agents[1]!, agentId: 'worker-independent', role: 'worker-c', instanceId: 'instance-c' }
    const calls: string[] = []
    const events: WebRelayCoordinatorEvent[] = []
    let coordinatorCalls = 0
    const reviewPrompts: string[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Respeta dependencias',
      platformId: 'chatgpt',
      agents: [agents[0]!, workerA, workerB, workerC],
      onEvent: event => events.push(event),
      sendPrompt: async (_prompt, _platformId, agentId) => {
        calls.push(agentId)
        if (agentId === agents[0]!.agentId) {
          coordinatorCalls++
          if (coordinatorCalls > 1) {
            reviewPrompts.push(_prompt)
            return 'Revisión: una tarea dependiente quedó bloqueada.'
          }
          return JSON.stringify({
            tasks: [
              { agentId: workerA.agentId, prompt: 'Falla.' },
              { agentId: workerB.agentId, prompt: 'Necesita A.', dependsOn: [workerA.agentId] },
              { agentId: workerC.agentId, prompt: 'No depende de A.' },
            ],
          })

        }
        if (agentId === workerA.agentId) throw new Error('Fallo requerido')
        return agentId === workerC.agentId ? 'Resultado independiente' : 'Revisión'
      },
    })

    expect(calls).not.toContain(workerB.agentId)
    expect(result.workerResponses).toMatchObject([
      { agentId: workerA.agentId, error: 'Fallo requerido' },
      { agentId: workerB.agentId, blocked: true, dependsOn: [workerA.agentId] },
      { agentId: workerC.agentId, response: 'Resultado independiente' },
    ])
    expect(events).toContainEqual({
      type: 'worker-blocked',
      agentId: workerB.agentId,
      dependencies: [workerA.agentId],
      reason: expect.stringContaining('no se completaron correctamente'),
    })
    expect(reviewPrompts[0]).toContain('Resultado independiente')
    expect(reviewPrompts[0]).toContain('Estado: No ejecutada.')
    expect(events.find(event => event.type === 'task-finished')).toMatchObject({
      status: 'partial',
      error: '1 worker falló; 1 tarea quedó bloqueada por dependencias',
    })
  })

  test('blocks dependents after unconfirmed delivery, preserves independent work, and never gives tools to the coordinator', async () => {
    const workerA = { ...agents[1]!, agentId: 'worker-unconfirmed', role: 'worker-a', instanceId: 'instance-a' }
    const workerB = { ...agents[1]!, agentId: 'worker-dependent', role: 'worker-b', instanceId: 'instance-b' }
    const workerC = { ...agents[1]!, agentId: 'worker-independent', role: 'worker-c', instanceId: 'instance-c' }
    const calls: Array<{ agentId: string; options?: { allowTools?: boolean } }> = []
    const events: WebRelayCoordinatorEvent[] = []
    let coordinatorCalls = 0
    const result = await runCoordinatedWebTask({
      prompt: 'No repitas si no se confirma la entrega',
      platformId: 'chatgpt',
      agents: [agents[0]!, workerA, workerB, workerC],
      onEvent: event => events.push(event),
      sendPrompt: async (_prompt, _platformId, agentId, options) => {
        calls.push({ agentId, options })
        if (agentId === agents[0]!.agentId) {
          coordinatorCalls++
          return coordinatorCalls === 1
            ? JSON.stringify({
              tasks: [
                { agentId: workerA.agentId, prompt: 'Inspecciona el área A.' },
                { agentId: workerB.agentId, prompt: 'Usa el resultado de A.', dependsOn: [workerA.agentId] },
                { agentId: workerC.agentId, prompt: 'Investiga independientemente.' },
              ],
            })
            : 'A no confirmó la entrega; revisa su conversación antes de actuar.'
        }
        if (agentId === workerA.agentId) {
          throw new WebPromptDeliveryUnconfirmedError('Entrega no confirmada.')
        }
        return 'Resultado independiente'
      },
    })

    expect(calls.filter(call => call.agentId === agents[0]!.agentId))
      .toEqual([
        { agentId: agents[0]!.agentId, options: { allowTools: false } },
        { agentId: agents[0]!.agentId, options: { allowTools: false } },
      ])
    expect(calls.map(call => call.agentId)).not.toContain(workerB.agentId)
    expect(result.workerResponses).toMatchObject([
      { agentId: workerA.agentId, uncertain: true, error: 'Entrega no confirmada.' },
      { agentId: workerB.agentId, blocked: true, dependsOn: [workerA.agentId] },
      { agentId: workerC.agentId, response: 'Resultado independiente' },
    ])
    expect(events).toContainEqual(expect.objectContaining({
      type: 'worker-uncertain',
      agentId: workerA.agentId,
    }))
    expect(events).toContainEqual(expect.objectContaining({
      type: 'worker-blocked',
      agentId: workerB.agentId,
      reason: expect.stringContaining('no se confirmó el resultado'),
    }))
    expect(result.reviewResponse).toContain('revisa su conversación')
  })

  test('blocks dependent prompts that would exceed the input limit instead of silently truncating results', async () => {
    const workerA = { ...agents[1]!, agentId: 'worker-large-result', role: 'worker-a', instanceId: 'instance-a' }
    const workerB = { ...agents[1]!, agentId: 'worker-needs-large-result', role: 'worker-b', instanceId: 'instance-b' }
    const calls: string[] = []
    const events: WebRelayCoordinatorEvent[] = []
    let coordinatorCalls = 0
    const result = await runCoordinatedWebTask({
      prompt: 'No recortes el contexto requerido',
      platformId: 'chatgpt',
      agents: [agents[0]!, workerA, workerB],
      onEvent: event => events.push(event),
      sendPrompt: async (_prompt, _platformId, agentId) => {
        calls.push(agentId)
        if (agentId === agents[0]!.agentId) {
          coordinatorCalls++
          return coordinatorCalls === 1
            ? JSON.stringify({
              tasks: [
                { agentId: workerA.agentId, prompt: 'Produce un resultado extenso.' },
                { agentId: workerB.agentId, prompt: 'Usa el resultado completo.', dependsOn: [workerA.agentId] },
              ],
            })
            : 'Revisión final'
        }
        return 'x'.repeat(12_000)
      },
    })

    expect(calls).not.toContain(workerB.agentId)
    expect(result.workerResponses[1]).toMatchObject({ agentId: workerB.agentId, blocked: true })
    expect(result.workerResponses[1]?.error).toContain('exceden el límite')
    expect(events.some(event => event.type === 'worker-blocked' && event.agentId === workerB.agentId)).toBe(true)
  })

  test('rejects unknown, self-referential, repeated and circular task dependencies before dispatching workers', async () => {
    const workerA = { ...agents[1]!, agentId: 'worker-a', role: 'worker-a', instanceId: 'instance-a' }
    const workerB = { ...agents[1]!, agentId: 'worker-b', role: 'worker-b', instanceId: 'instance-b' }
    const invalidPlans = [
      {
        tasks: [
          { agentId: workerA.agentId, prompt: 'A', dependsOn: ['missing-worker'] },
          { agentId: workerB.agentId, prompt: 'B' },
        ],
      },
      {
        tasks: [
          { agentId: workerA.agentId, prompt: 'A', dependsOn: [workerA.agentId] },
          { agentId: workerB.agentId, prompt: 'B' },
        ],
      },
      {
        tasks: [
          { agentId: workerA.agentId, prompt: 'A', dependsOn: [workerB.agentId, workerB.agentId] },
          { agentId: workerB.agentId, prompt: 'B' },
        ],
      },
      {
        tasks: [
          { agentId: workerA.agentId, prompt: 'A', dependsOn: [workerB.agentId] },
          { agentId: workerB.agentId, prompt: 'B', dependsOn: [workerA.agentId] },
        ],
      },
    ]
    const expectedErrors = ['no disponibles', 'no puede depender de sí misma', 'repite una dependencia', 'dependencia circular']
    for (const [index, plan] of invalidPlans.entries()) {
      const calls: string[] = []
      await expect(runCoordinatedWebTask({
        prompt: 'Valida las dependencias',
        platformId: 'chatgpt',
        agents: [agents[0]!, workerA, workerB],
        sendPrompt: async (_prompt, _platformId, agentId) => {
          calls.push(agentId)
          return JSON.stringify(plan)
        },
      })).rejects.toThrow(expectedErrors[index]!)
      expect(calls).toEqual([agents[0]!.agentId])
    }
  })

  test('sends a direct task when only one configured agent is available', async () => {
    const calls: string[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Responde esto',
      platformId: 'chatgpt',
      agents: agents.slice(0, 1),
      sendPrompt: async (_prompt, _platformId, agentId) => {
        calls.push(agentId)
        return 'Respuesta directa'
      },
    })
    expect(result).toMatchObject({
      dispatchMode: 'direct',
      directAgentId: 'relay-primary',
      directResponse: 'Respuesta directa',
    })
    expect(calls).toEqual(['relay-primary'])
  })

  test('routes directly to a worker when no coordinator was launched', async () => {
    const calls: string[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Revisa esto',
      platformId: 'chatgpt',
      agents: agents.slice(1, 2),
      sendPrompt: async (prompt, _platformId, agentId) => {
        calls.push(`${agentId}:${prompt}`)
        return 'Worker responde directamente'
      },
    })

    expect(result).toMatchObject({
      dispatchMode: 'direct',
      directAgentId: 'relay-worker-2',
      directResponse: 'Worker responde directamente',
    })
    expect(calls).toEqual(['relay-worker-2:Revisa esto'])
  })

  test('routes to the Web coordinator directly when it has no workers yet', async () => {
    const calls: string[] = []
    const coordinator = agents[0]!
    const result = await runCoordinatedWebTask({
      prompt: 'Ayúdame a definir el proyecto antes de lanzar workers',
      platformId: 'chatgpt',
      agents: [coordinator],
      coordinatorAgentId: coordinator.agentId,
      orchestratorBrain: 'web',
      sendPrompt: async (prompt, _platformId, agentId) => {
        calls.push(`${agentId}:${prompt}`)
        return 'Puedo ayudarte a planificar antes de delegar.'
      },
    })

    expect(result).toMatchObject({
      dispatchMode: 'direct',
      directAgentId: coordinator.agentId,
      directResponse: 'Puedo ayudarte a planificar antes de delegar.',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain(
      `${coordinator.agentId}:Ayúdame a definir el proyecto antes de lanzar workers`,
    )
    expect(calls[0]).toContain('<openmcp_worker_launch_proposal>')
  })

  test('uses an API brain to coordinate one or more Relay workers without a coordinator Relay', async () => {
    const worker = agents[1]!
    const prompts: string[] = []
    const events: WebRelayCoordinatorEvent[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Investiga el comportamiento',
      platformId: 'chatgpt',
      agents: [worker],
      orchestratorBrain: 'api',
      generateCoordinatorResponse: async prompt => {
        prompts.push(prompt)
        return prompts.length === 1
          ? JSON.stringify({
            tasks: [{ agentId: worker.agentId, prompt: 'Analiza el flujo real.' }],
          })
          : 'Revisión del resultado del worker.'
      },
      onEvent: event => events.push(event),
      sendPrompt: async (_prompt, _platformId, agentId) => {
        expect(agentId).toBe(worker.agentId)
        return 'El flujo procesa la respuesta.'
      },
    })

    expect(result).toMatchObject({
      dispatchMode: 'coordinated',
      coordinatorId: 'orchestrator-api',
      workerResponses: [{ agentId: worker.agentId, response: 'El flujo procesa la respuesta.' }],
      reviewResponse: 'Revisión del resultado del worker.',
    })
    expect(prompts).toHaveLength(2)
    expect(events.some(event => event.type === 'planning-started')).toBe(true)
    expect(events.some(event => event.type === 'review-response')).toBe(true)
    const started = events.find(event => event.type === 'task-started')
    const finished = events.find(event => event.type === 'task-finished')
    expect(started?.taskId).toBeTruthy()
    expect(finished).toMatchObject({ taskId: started?.taskId, status: 'complete' })
  })

  test('converses directly with the API coordinator when no Relay workers are configured', async () => {
    const events: WebRelayCoordinatorEvent[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Ayúdame a organizar una idea.',
      platformId: 'chatgpt',
      agents: [],
      orchestratorBrain: 'api',
      generateCoordinatorResponse: async prompt => {
        expect(prompt).toContain('Ayúdame a organizar una idea.')
        return 'Claro, empecemos por definir el objetivo.'
      },
      sendPrompt: async () => {
        throw new Error('No se deben enviar tareas a workers inexistentes.')
      },
      onEvent: event => events.push(event),
    })

    expect(result).toMatchObject({
      dispatchMode: 'direct',
      coordinatorId: 'orchestrator-api',
      directAgentId: 'orchestrator-api',
      directResponse: 'Claro, empecemos por definir el objetivo.',
      workerResponses: [],
    })
    expect(events).toContainEqual(expect.objectContaining({
      type: 'direct-response',
      agentId: 'orchestrator-api',
    }))
  })

  test('publishes an API coordinator worker-launch proposal without dispatching a launch', async () => {
    const events: WebRelayCoordinatorEvent[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Necesito nuevos workers.',
      platformId: 'chatgpt',
      agents: [],
      orchestratorBrain: 'api',
      generateCoordinatorResponse: async (_prompt, onLaunchProposal) => {
        onLaunchProposal?.({ platformId: 'chatgpt', count: 2 })
        return 'Preparé una propuesta; espera tu confirmación.'
      },
      sendPrompt: async () => {
        throw new Error('No se deben enviar tareas a workers inexistentes.')
      },
      onEvent: event => events.push(event),
    })

    expect(result.directResponse).toContain('espera tu confirmación')
    expect(events).toContainEqual({
      type: 'launch-proposal',
      agentId: 'orchestrator-api',
      proposal: { platformId: 'chatgpt', count: 2 },
    })
  })

  test('publishes a local coordinator launch proposal and strips its protocol from the user response', async () => {
    const events: WebRelayCoordinatorEvent[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Ayúdame a organizar el proyecto.',
      platformId: 'chatgpt',
      agents: [],
      orchestratorBrain: 'local',
      localCoordinatorId: 'antigravity-local-1',
      generateCoordinatorResponse: async prompt => {
        expect(prompt).toContain('<openmcp_worker_launch_proposal>')
        return '<openmcp_worker_launch_proposal>{"count":2}</openmcp_worker_launch_proposal>\nPuedo preparar dos workers.'
      },
      sendPrompt: async () => {
        throw new Error('No se deben enviar tareas a workers inexistentes.')
      },
      onEvent: event => events.push(event),
    })

    expect(result.directResponse).toBe('Puedo preparar dos workers.')
    expect(events).toContainEqual({
      type: 'launch-proposal',
      agentId: 'antigravity-local-1',
      proposal: { platformId: 'chatgpt', count: 2 },
    })
  })

  test('rejects an invalid proposal from a non-API coordinator without launching anything', async () => {
    const events: WebRelayCoordinatorEvent[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Organiza la tarea.',
      platformId: 'chatgpt',
      agents: [],
      orchestratorBrain: 'local',
      generateCoordinatorResponse: async () =>
        '<openmcp_worker_launch_proposal>{"count":21}</openmcp_worker_launch_proposal>',
      sendPrompt: async () => {
        throw new Error('No se deben enviar tareas a workers inexistentes.')
      },
      onEvent: event => events.push(event),
    })

    expect(result.directResponse).toContain('bloque era inválido')
    expect(result.directResponse).toContain('no se inició nada')
    expect(events.some(event => event.type === 'launch-proposal')).toBe(false)
  })

  test('publishes a dedicated Web coordinator launch proposal without starting workers', async () => {
    const events: WebRelayCoordinatorEvent[] = []
    const coordinator = agents[0]!
    const result = await runCoordinatedWebTask({
      prompt: 'Ayúdame a organizar el proyecto.',
      platformId: 'chatgpt',
      agents: [coordinator],
      coordinatorAgentId: coordinator.agentId,
      orchestratorBrain: 'web',
      sendPrompt: async prompt => {
        expect(prompt).toContain('<openmcp_worker_launch_proposal>')
        return '<openmcp_worker_launch_proposal>{"count":1}</openmcp_worker_launch_proposal>\nPrimero organicemos el alcance.'
      },
      onEvent: event => events.push(event),
    })

    expect(result.directResponse).toBe('Primero organicemos el alcance.')
    expect(events).toContainEqual({
      type: 'launch-proposal',
      agentId: coordinator.agentId,
      proposal: { platformId: 'chatgpt', count: 1 },
    })
  })

  test('converses directly with a verified local coordinator when no Relay workers are configured', async () => {
    const prompts: string[] = []
    const events: WebRelayCoordinatorEvent[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Ayúdame a ordenar este proyecto.',
      platformId: 'chatgpt',
      agents: [],
      orchestratorBrain: 'local',
      localCoordinatorId: 'antigravity-local-1',
      generateCoordinatorResponse: async prompt => {
        prompts.push(prompt)
        return 'Empecemos por identificar el objetivo.'
      },
      sendPrompt: async () => {
        throw new Error('No se deben enviar tareas a workers inexistentes.')
      },
      onEvent: event => events.push(event),
    })

    expect(result).toMatchObject({
      dispatchMode: 'direct',
      coordinatorId: 'antigravity-local-1',
      directAgentId: 'antigravity-local-1',
      directResponse: 'Empecemos por identificar el objetivo.',
      workerResponses: [],
    })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('Ayúdame a ordenar este proyecto.')
    expect(events).toContainEqual(expect.objectContaining({
      type: 'direct-response',
      agentId: 'antigravity-local-1',
    }))
  })

  test('uses a local coordinator to plan and review Relay worker tasks', async () => {
    const worker = agents[1]!
    const prompts: string[] = []
    const results = await runCoordinatedWebTask({
      prompt: 'Revisa el contrato del endpoint.',
      platformId: 'chatgpt',
      agents: [worker],
      orchestratorBrain: 'local',
      localCoordinatorId: 'antigravity-local-1',
      generateCoordinatorResponse: async prompt => {
        prompts.push(prompt)
        return prompts.length === 1
          ? JSON.stringify({
            tasks: [{
              agentId: worker.agentId,
              prompt: 'Inspecciona el contrato del endpoint.',
              objective: 'Revisar entradas y respuestas.',
              expectedResult: 'Lista de hallazgos.',
              constraints: ['No modificar archivos.'],
              references: [],
              dependsOn: [],
            }],
          })
          : 'El resultado cubre entradas y respuestas.'
      },
      sendPrompt: async (_prompt, _platformId, agentId) => {
        expect(agentId).toBe(worker.agentId)
        return 'El endpoint valida los campos requeridos.'
      },
    })

    expect(results).toMatchObject({
      dispatchMode: 'coordinated',
      coordinatorId: 'antigravity-local-1',
      workerResponses: [{ agentId: worker.agentId, response: 'El endpoint valida los campos requeridos.' }],
      reviewResponse: 'El resultado cubre entradas y respuestas.',
    })
    expect(prompts).toHaveLength(2)
  })

  test('routes to an explicitly selected worker instead of starting coordination', async () => {
    const calls: string[] = []
    const result = await runCoordinatedWebTask({
      prompt: 'Inspecciona el contrato',
      platformId: 'chatgpt',
      agents,
      coordinatorAgentId: 'relay-primary',
      directAgentId: 'relay-worker-2',
      sendPrompt: async (prompt, _platformId, agentId) => {
        calls.push(`${agentId}:${prompt}`)
        return 'Respuesta del worker'
      },
    })

    expect(result.dispatchMode).toBe('direct')
    expect(result.directAgentId).toBe('relay-worker-2')
    expect(calls).toEqual(['relay-worker-2:Inspecciona el contrato'])
  })

  test('rejects a worker selected as coordinator before dispatching any prompt', async () => {
    const calls: string[] = []
    await expect(runCoordinatedWebTask({
      prompt: 'Revisa esto', platformId: 'chatgpt', agents,
      coordinatorAgentId: 'relay-worker-2',
      sendPrompt: async (_prompt, _platformId, agentId) => {
        calls.push(agentId)
        return 'Unexpected dispatch'
      },
    })).rejects.toThrow('relay-worker-2')
    expect(calls).toEqual([])
  })

  test('routes work to an authenticated worker under a dedicated clean coordinator', async () => {
    const calls: string[] = []
    const mixedSessionAgents = agents.map(agent => agent.agentId === 'relay-worker-2'
      ? { ...agent, sessionMode: 'authenticated' as const } : agent)
    const result = await runCoordinatedWebTask({
      prompt: 'Revisa esto', platformId: 'chatgpt', agents: mixedSessionAgents,
      coordinatorAgentId: 'relay-primary',
      sendPrompt: async (_prompt, _platformId, agentId) => {
        calls.push(agentId)
        if (calls.length === 1) return JSON.stringify({
          tasks: [{ agentId: 'relay-worker-2', prompt: 'Inspect the entrypoint.' }],
        })
        return 'Resultado'
      },
    })
    expect(result.coordinatorId).toBe('relay-primary')
    expect(result.workerResponses).toEqual([{
      agentId: 'relay-worker-2', task: 'Inspect the entrypoint.', response: 'Resultado',
    }])
    expect(calls).toEqual(['relay-primary', 'relay-worker-2', 'relay-primary'])
  })

  test('reports a stale selected coordinator rather than silently selecting another instance', async () => {
    await expect(runCoordinatedWebTask({
      prompt: 'Revisa esto',
      platformId: 'chatgpt',
      agents,
      coordinatorAgentId: 'removed-agent',
      sendPrompt: async () => 'no debe ejecutarse',
    })).rejects.toThrow('removed-agent')
  })
})
