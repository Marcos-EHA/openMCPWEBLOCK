import { describe, expect, test } from 'bun:test'
import type { AgentState } from './orchestration/types.js'
import {
  APPROX_PROCESS_MEMORY_BYTES,
  MIN_FREE_MEMORY_RESERVE_BYTES,
  assessLaunchMemory,
  getMinimumRelayCount,
  hasRequiredLaunchRoles,
  isWebCoordinatorRole,
  resolveRelayLaunchCoordination,
  selectConfiguredReadyRelays,
  selectStartupReadyRelays,
} from './launchPolicy.js'

function makeAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'relay-1',
    platformId: 'chatgpt',
    status: 'ready',
    debugPort: 9222,
    sessionMode: 'authenticated',
    activeExecutions: 0,
    unknownExecutions: 0,
    createdAt: 1,
    ...overrides,
  }
}

describe('Web Relay launch policy', () => {
  test('treats memory as an estimate and flags launches that cross the reserve threshold', () => {
    expect(assessLaunchMemory(MIN_FREE_MEMORY_RESERVE_BYTES, 0).lowMemory).toBe(false)
    expect(assessLaunchMemory(
      MIN_FREE_MEMORY_RESERVE_BYTES + APPROX_PROCESS_MEMORY_BYTES * 2,
      2,
    ).lowMemory).toBe(false)
    expect(assessLaunchMemory(
      MIN_FREE_MEMORY_RESERVE_BYTES + APPROX_PROCESS_MEMORY_BYTES * 2 - 1,
      2,
    )).toMatchObject({
      instanceCount: 2,
      estimatedBytes: APPROX_PROCESS_MEMORY_BYTES * 2,
      lowMemory: true,
    })
    expect(() => assessLaunchMemory(-1, 1)).toThrow()
  })

  test('recognizes the primary and numbered Web coordinator candidate roles', () => {
    expect(isWebCoordinatorRole('primary')).toBe(true)
    expect(isWebCoordinatorRole('orchestrator-2')).toBe(true)
    expect(isWebCoordinatorRole('worker-2')).toBe(false)
    expect(isWebCoordinatorRole(undefined)).toBe(false)
  })

  test('keeps ready instances matching their requested session mode', () => {
    const ready = makeAgent()
    const failed = makeAgent({ agentId: 'relay-2', status: 'error', debugPort: undefined })

    expect(selectStartupReadyRelays([ready, failed], [
      { agentId: 'relay-1', sessionMode: 'authenticated' },
      { agentId: 'relay-2', sessionMode: 'authenticated' },
    ])).toEqual([ready])
  })

  test('excludes instances without a port or with mismatched session metadata', () => {
    const noPort = makeAgent({ agentId: 'relay-2', debugPort: undefined })
    const wrongMode = makeAgent({ agentId: 'relay-3', sessionMode: 'clean' })

    expect(selectStartupReadyRelays([noPort, wrongMode], [
      { agentId: 'relay-2', sessionMode: 'authenticated' },
      { agentId: 'relay-3', sessionMode: 'authenticated' },
    ])).toEqual([])
  })

  test('requires workers only when the launch requests workers', () => {
    expect(getMinimumRelayCount('agent')).toBe(2)
    expect(getMinimumRelayCount('agent', false)).toBe(1)
    expect(getMinimumRelayCount('agent', false, false)).toBe(0)
    expect(getMinimumRelayCount('user')).toBe(1)
  })

  test('requires a Web coordinator and only requires a worker when requested', () => {
    const coordinator = makeAgent({ agentId: 'primary', role: 'primary' })
    const worker = makeAgent({ agentId: 'worker', role: 'worker-1' })
    const secondCoordinator = makeAgent({ agentId: 'orchestrator-2', role: 'orchestrator-2' })
    const manual = makeAgent({ agentId: 'manual-1', role: 'manual-user-1' })

    expect(hasRequiredLaunchRoles([coordinator, worker], true)).toBe(true)
    expect(hasRequiredLaunchRoles([coordinator], true, false)).toBe(true)
    expect(hasRequiredLaunchRoles([coordinator, secondCoordinator], true)).toBe(false)
    expect(hasRequiredLaunchRoles([coordinator, secondCoordinator], true, false)).toBe(true)
    expect(hasRequiredLaunchRoles([coordinator, manual], true)).toBe(false)
    expect(hasRequiredLaunchRoles([worker], true)).toBe(false)
    expect(hasRequiredLaunchRoles([coordinator, secondCoordinator], false)).toBe(true)
    expect(getMinimumRelayCount('agent', true, false)).toBe(1)
    expect(getMinimumRelayCount('agent', true, true)).toBe(2)
  })

  test('requires an API or Web orchestrator in Agent conversations', () => {
    expect(resolveRelayLaunchCoordination({
      purpose: 'agent',
      orchestratorBrain: 'api',
    })).toEqual({ coordinateTasks: true, launchCoordinator: false })

    expect(resolveRelayLaunchCoordination({
      purpose: 'agent',
      orchestratorBrain: 'web',
    })).toEqual({ coordinateTasks: true, launchCoordinator: true })

    expect(() => resolveRelayLaunchCoordination({
      purpose: 'agent',
      orchestratorBrain: 'api',
      coordinateTasks: false,
    })).toThrow('Agent mode always requires an orchestrator')

    expect(() => resolveRelayLaunchCoordination({
      purpose: 'agent',
      orchestratorBrain: 'web',
      launchCoordinator: false,
    })).toThrow('requires a dedicated Relay coordinator')
  })

  test('keeps User conversations manual and rejects coordinator requests', () => {
    expect(resolveRelayLaunchCoordination({
      purpose: 'user',
      orchestratorBrain: 'api',
    })).toEqual({ coordinateTasks: false, launchCoordinator: false })

    expect(() => resolveRelayLaunchCoordination({
      purpose: 'user',
      orchestratorBrain: 'web',
      coordinateTasks: true,
    })).toThrow('does not launch an orchestrator')
  })

  test('keeps manual and Sentinel guest instances outside the Workspace worker pool', () => {
    const configured = makeAgent({ agentId: 'configured', role: 'primary' })
    const manual = makeAgent({ agentId: 'manual', role: 'manual-user-1' })
    const sentinelGuest = makeAgent({
      agentId: 'sentinel-chatgpt-guest-1',
      role: 'sentinel-guest-1',
    })

    expect(selectConfiguredReadyRelays(
      [configured, manual, sentinelGuest],
      ['configured', 'manual', 'sentinel-chatgpt-guest-1'],
    )).toEqual([configured])
    expect(selectConfiguredReadyRelays([configured, manual], [])).toEqual([])
  })
})
