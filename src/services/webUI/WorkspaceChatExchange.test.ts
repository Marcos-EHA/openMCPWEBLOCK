import { describe, expect, test } from 'bun:test'
import { TRUNCATION_MARKER, classifyFailure, classifySendOutcome } from './WorkspaceChatExchange.js'

describe('classifySendOutcome', () => {
  test('records a real assistant reply only with verified delivery and text', () => {
    const record = classifySendOutcome({
      channel: 'direct',
      delivery: 'submitted',
      responseStatus: 'received',
      response: 'real answer',
    })
    expect(record).toMatchObject({
      role: 'assistant',
      text: 'real answer',
      delivery: 'submitted',
      responseState: 'complete',
    })
  })

  test('treats a direct reply without explicit status as received when it has text', () => {
    expect(classifySendOutcome({ channel: 'direct', response: 'answer' })).toMatchObject({
      role: 'assistant',
      responseState: 'complete',
    })
  })

  test('marks the Antigravity truncation notice as a truncated reply', () => {
    const record = classifySendOutcome({
      channel: 'direct',
      delivery: 'submitted',
      responseStatus: 'received',
      response: `start of a long answer\n\n${TRUNCATION_MARKER} la respuesta completa permanece en Antigravity.]`,
    })
    expect(record).toMatchObject({ role: 'assistant', responseState: 'truncated' })
  })

  test('never turns a queued task into an assistant message', () => {
    const record = classifySendOutcome({
      channel: 'task-handoff',
      response: '[Prompt enviado como tarea pendiente a Claude Desktop]',
    })
    expect(record.role).toBe('status')
    expect(record.responseState).toBe('pending')
    expect(record.delivery).toBe('unknown')
    expect(record.text).not.toContain('Claude Desktop')
  })

  test('keeps a pending response as status without assistant text', () => {
    const record = classifySendOutcome({
      channel: 'direct',
      delivery: 'submitted',
      responseStatus: 'pending',
    })
    expect(record).toMatchObject({ role: 'status', delivery: 'submitted', responseState: 'pending' })
  })

  test('does not store a reply when delivery could not be confirmed', () => {
    const record = classifySendOutcome({
      channel: 'direct',
      delivery: 'unknown',
      responseStatus: 'received',
      response: 'text that must not be trusted',
    })
    expect(record.role).toBe('status')
    expect(record.responseState).toBe('indeterminate')
    expect(record.text).not.toContain('must not be trusted')
  })

  test('treats empty or whitespace-only text as indeterminate, not as an answer', () => {
    for (const response of ['', '   \n']) {
      const record = classifySendOutcome({
        channel: 'direct',
        delivery: 'submitted',
        responseStatus: 'received',
        response,
      })
      expect(record).toMatchObject({ role: 'status', responseState: 'indeterminate' })
    }
  })

  test('a missing reply with no status is pending, never complete', () => {
    expect(classifySendOutcome({ channel: 'direct' })).toMatchObject({
      role: 'status',
      responseState: 'pending',
    })
  })
})

describe('classifyFailure', () => {
  test('a timeout stays indeterminate so it cannot release a resend', () => {
    const record = classifyFailure(
      'Timed out waiting for a completed assistant response after 90s. Completion is unconfirmed; do not automatically resend the prompt.',
    )
    expect(record).toMatchObject({ role: 'error', delivery: 'unknown', responseState: 'indeterminate' })
  })

  test('an unknown error is indeterminate', () => {
    expect(classifyFailure('Something unexpected')).toMatchObject({
      delivery: 'unknown',
      responseState: 'indeterminate',
    })
  })

  test('pre-send aborts from the Antigravity adapter are recorded as not sent', () => {
    for (const message of [
      'Antigravity changed the target or disabled sending; no send action was taken. Check the composer before retrying.',
      'This conversation was last verified with "a", but Antigravity currently shows "b". no prompt was entered or sent.',
    ]) {
      expect(classifyFailure(message)).toMatchObject({ delivery: 'not-sent', responseState: 'failed' })
    }
  })

  test('an explicit notSent flag marks a preflight failure', () => {
    expect(classifyFailure('Master Session is not open.', { notSent: true })).toMatchObject({
      delivery: 'not-sent',
      responseState: 'failed',
    })
  })
})
