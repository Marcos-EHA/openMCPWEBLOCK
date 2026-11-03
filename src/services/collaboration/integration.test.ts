import { describe, expect, test } from 'bun:test'
import type { OrchestratorEvent } from '../webRelay/orchestration/types.js'
import { initializeCollaboration } from './integration.js'

describe('initializeCollaboration', () => {
  test('does not attach duplicate event listeners when initialized repeatedly', () => {
    const relayListeners: Array<(event: OrchestratorEvent) => void> = []
    const activityListeners: Array<() => void> = []
    const now = Date.now()
    const activity = {
      taskId: `task-${now}`,
      prompt: 'Test task',
      startedAt: now,
      status: 'running' as const,
      agents: [],
    }
    const relayBus = {
      subscribe: (listener: (event: OrchestratorEvent) => void) => {
        relayListeners.push(listener)
        return () => relayListeners.splice(relayListeners.indexOf(listener), 1)
      },
    }
    const activityStore = {
      subscribe: (listener: () => void) => {
        activityListeners.push(listener)
        return () => activityListeners.splice(activityListeners.indexOf(listener), 1)
      },
      getSnapshot: () => [activity],
    }

    const first = initializeCollaboration({ relayBus, activityStore })
    const second = initializeCollaboration({ relayBus, activityStore })

    expect(second).toBe(first)
    expect(relayListeners).toHaveLength(1)
    expect(activityListeners).toHaveLength(1)

    const initialMessages = first.curator.getContent().messages.length
    activityListeners[0]?.()
    activityListeners[0]?.()
    expect(first.curator.getContent().messages).toHaveLength(initialMessages + 1)

    first.disconnect()
    expect(relayListeners).toHaveLength(0)
    expect(activityListeners).toHaveLength(0)

    const third = initializeCollaboration({ relayBus, activityStore })
    first.disconnect()
    expect(initializeCollaboration({ relayBus, activityStore })).toBe(third)
    third.disconnect()
  })
})
