import { describe, expect, test } from 'bun:test'
import { isAssistantResponseReady } from './AssistantResponseCapture.js'

describe('assistant response capture readiness', () => {
  test('recognizes new text in a reused assistant node', () => {
    expect(isAssistantResponseReady(
      { messageCount: 1, text: 'Previous answer' },
      { messageCount: 1, text: 'New answer' },
      false,
      12_000,
    )).toBe(true)
  })

  test('waits for generation to finish before accepting changed text', () => {
    const previous = { messageCount: 1, text: 'Previous answer' }
    const current = { messageCount: 1, text: 'Partial answer' }

    expect(isAssistantResponseReady(previous, current, false, 2_000)).toBe(false)
    expect(isAssistantResponseReady(previous, current, true, 2_000)).toBe(true)
  })

  test('recognizes a new assistant message after the fallback delay', () => {
    expect(isAssistantResponseReady(
      { messageCount: 1, text: 'Previous answer' },
      { messageCount: 2, text: 'New answer' },
      false,
      12_000,
    )).toBe(true)
  })

  test('does not treat an empty new message as the previous answer', () => {
    expect(isAssistantResponseReady(
      { messageCount: 1, text: 'Previous answer' },
      { messageCount: 2, text: null },
      false,
      30_000,
    )).toBe(false)
  })

  test('does not accept unchanged content even after generation starts', () => {
    expect(isAssistantResponseReady(
      { messageCount: 1, text: 'Previous answer' },
      { messageCount: 1, text: 'Previous answer' },
      true,
      30_000,
    )).toBe(false)
  })
})
