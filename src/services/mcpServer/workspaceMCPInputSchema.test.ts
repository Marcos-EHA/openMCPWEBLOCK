import { describe, expect, test } from 'bun:test'
import { workspaceMCPInputSchema } from './workspaceMCPInputSchema.js'

describe('workspace MCP input schemas', () => {
  test('allows pairing with a one-time code or reconnecting with a token', () => {
    const schema = workspaceMCPInputSchema('workspace_join', {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    })

    expect(schema.oneOf).toEqual([
      { required: ['id', 'provider', 'displayName', 'pairingCode'] },
      { required: ['accessToken'] },
    ])
    expect(schema.properties).toHaveProperty('pairingCode')
    expect(schema.properties).toHaveProperty('accessToken')
  })

  test('adds access tokens to protected tools and keeps optional instance selection', () => {
    const schema = workspaceMCPInputSchema('workspace_list_local_conversations', {
      type: 'object',
      properties: { instanceId: { type: 'string' } },
      required: ['instanceId'],
    })

    expect(schema.required).toEqual(['accessToken'])
    expect(schema.properties).toHaveProperty('instanceId')
    expect(schema.properties).toHaveProperty('accessToken')
  })

  test('keeps only the narrowly scoped connection request tools available before pairing', () => {
    const request = workspaceMCPInputSchema('workspace_request_join', {
      type: 'object',
      properties: { participantId: { type: 'string' } },
      required: ['participantId'],
    })
    const poll = workspaceMCPInputSchema('workspace_poll_join_request', {
      type: 'object',
      properties: { requestId: { type: 'string' }, requestSecret: { type: 'string' } },
      required: ['requestId', 'requestSecret'],
    })

    expect(request.required).toEqual(['participantId'])
    expect(request.properties).not.toHaveProperty('accessToken')
    expect(poll.required).toEqual(['requestId', 'requestSecret'])
    expect(poll.properties).not.toHaveProperty('accessToken')
  })
})
