import { describe, expect, test } from 'bun:test'
import {
  isProvisionalConversationId,
  shouldMoveExchangeToActiveConversation,
} from './WorkspaceConversationIdentity.js'

describe('Workspace conversation identity', () => {
  test('recognizes only the known provisional conversation ids', () => {
    expect(isProvisionalConversationId('main')).toBe(true)
    expect(isProvisionalConversationId('new')).toBe(true)
    expect(isProvisionalConversationId('claude-chat-123')).toBe(false)
  })

  test('moves a provisional exchange only after the page reports a real conversation id', () => {
    expect(shouldMoveExchangeToActiveConversation('new', 'claude-chat-123')).toBe(true)
    expect(shouldMoveExchangeToActiveConversation('main', 'chat-123')).toBe(true)
  })

  test('does not move unrelated history or reassign a conversation with a stable id', () => {
    expect(shouldMoveExchangeToActiveConversation('main', 'main')).toBe(false)
    expect(shouldMoveExchangeToActiveConversation('new', 'new')).toBe(false)
    expect(shouldMoveExchangeToActiveConversation('new', '')).toBe(false)
    expect(shouldMoveExchangeToActiveConversation('new', '  ')).toBe(false)
    expect(shouldMoveExchangeToActiveConversation('claude-chat-123', 'claude-chat-456')).toBe(false)
    expect(shouldMoveExchangeToActiveConversation('claude-chat-123', 'new')).toBe(false)
  })
})
