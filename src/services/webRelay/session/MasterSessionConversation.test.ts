import { describe, expect, mock, test } from 'bun:test'
import { createMasterSessionConversation } from './MasterSessionConversation.js'

const claudeSource = {
  id: 'test-master',
  name: 'Test Master',
  profileDir: 'master-session-test',
  debugPort: 9400,
  platformId: 'claude' as const,
}

function makeConversation(overrides: {
  port?: number | null
  authenticated?: boolean
  canConverse?: boolean
  platformId?: 'claude' | 'arena' | 'useai'
} = {}) {
  const source = {
    ...claudeSource,
    platformId: overrides.platformId ?? claudeSource.platformId,
  }
  const getMasterSessionSource = mock(() => source)
  const findActiveMasterPort = mock(async () => overrides.port === undefined ? source.debugPort : overrides.port)
  const getMasterSessionStatus = mock(async () => ({
    active: true,
    debugPort: source.debugPort,
    hasValidSession: overrides.authenticated ?? true,
    canConverse: overrides.canConverse,
  }))
  const sendPrompt = mock(async () => 'response')
  const send = createMasterSessionConversation({
    findActiveMasterPort,
    getMasterSessionSource,
    getMasterSessionStatus,
    sendPrompt,
  })
  return { send, findActiveMasterPort, getMasterSessionStatus, sendPrompt }
}

describe('MasterSessionConversation', () => {
  test('routes an authenticated direct message to its selected Master without Relay fallback', async () => {
    const { send, sendPrompt } = makeConversation()
    expect(await send(claudeSource.id, '  hola  ')).toBe('response')
    expect(sendPrompt).toHaveBeenCalledWith(
      'hola',
      claudeSource.platformId,
      claudeSource.id,
      claudeSource.debugPort,
    )
  })

  test('explains how to open an inactive Master without silently starting or navigating it', async () => {
    const { send, sendPrompt } = makeConversation({ port: null })
    await expect(send(claudeSource.id, 'hola')).rejects.toThrow(
      'Open it with /mcp master-session open test-master',
    )
    expect(sendPrompt).not.toHaveBeenCalled()
  })

  test('does not send to a Master without an authenticated platform session', async () => {
    const { send, sendPrompt } = makeConversation({ authenticated: false })
    await expect(send(claudeSource.id, 'hola')).rejects.toThrow('is not ready for a conversation')
    expect(sendPrompt).not.toHaveBeenCalled()
  })

  test('allows Arena Direct Chat when its composer is ready without claiming authentication', async () => {
    const { send, sendPrompt } = makeConversation({
      platformId: 'arena',
      authenticated: false,
      canConverse: true,
    })

    expect(await send(claudeSource.id, 'hola')).toBe('response')
    expect(sendPrompt).toHaveBeenCalledWith(
      'hola',
      'arena',
      claudeSource.id,
      claudeSource.debugPort,
    )
  })

  test('does not send to Arena when its Direct Chat composer is unavailable', async () => {
    const { send, sendPrompt } = makeConversation({
      platformId: 'arena',
      authenticated: false,
      canConverse: false,
    })

    await expect(send(claudeSource.id, 'hola')).rejects.toThrow('not ready for a conversation')
    expect(sendPrompt).not.toHaveBeenCalled()
  })

  test('allows Use AI direct messages when its composer is ready without claiming authentication', async () => {
    const { send, sendPrompt } = makeConversation({
      platformId: 'useai',
      authenticated: false,
      canConverse: true,
    })

    expect(await send(claudeSource.id, 'hola')).toBe('response')
    expect(sendPrompt).toHaveBeenCalledWith(
      'hola',
      'useai',
      claudeSource.id,
      claudeSource.debugPort,
    )
  })

  test('does not send to Use AI when its composer is unavailable', async () => {
    const { send, sendPrompt } = makeConversation({
      platformId: 'useai',
      authenticated: false,
      canConverse: false,
    })

    await expect(send(claudeSource.id, 'hola')).rejects.toThrow('not ready for a conversation')
    expect(sendPrompt).not.toHaveBeenCalled()
  })

  test('rejects empty messages before querying the selected Master', async () => {
    const { send, findActiveMasterPort } = makeConversation()
    await expect(send(claudeSource.id, '  ')).rejects.toThrow('A non-empty prompt is required')
    expect(findActiveMasterPort).not.toHaveBeenCalled()
  })
})
