import { describe, expect, test } from 'bun:test'
import { CHECK_PENDING_CALLS, formatToolResultMessage, getBridgeScript } from './BridgeScript.js'

describe('Web Relay tool result formatting', () => {
  test('preserves the call ID so the assistant can correlate a result to its invocation', () => {
    expect(formatToolResultMessage([{
      id: 'call-42',
      name: 'Read',
      output: 'file contents',
      isError: false,
    }])).toBe(
      '<function_results>\n' +
      '<result call_id="call-42">\n' +
      '<output name="Read">\n' +
      'file contents\n' +
      '</output>\n' +
      '</result>\n' +
      '</function_results>',
    )
  })

  describe('Web Relay JSONL call detection', () => {
    const evaluateBridge = (text: string) => {
      const pendingTimeouts: Array<() => void> = []
      const window: Record<string, any> = {}
      const message = { textContent: text }
      const document = {
        body: {},
        querySelectorAll: (selector: string) => {
          expect(selector).toContain('[data-testid*="response"]')
          return [message]
        },
      }
      class MutationObserver {
        observe() {}
      }

      new Function(
        'window',
        'document',
        'MutationObserver',
        'setInterval',
        'setTimeout',
        getBridgeScript(),
      )(
        window,
        document,
        MutationObserver,
        () => 0,
        (callback: () => void) => {
          pendingTimeouts.push(callback)
          return 0
        },
      )
      pendingTimeouts[0]!()
      return JSON.parse(
        new Function('window', `return (${CHECK_PENDING_CALLS})`)(window) as string,
      )
    }

    test('recognizes completed SuperAssistant JSONL calls in a Use AI response container', () => {
      const call = (callId: number) => [
        JSON.stringify({ type: 'function_call_start', name: 'read_file', call_id: callId }),
        JSON.stringify({ type: 'parameter', key: 'path', value: 'src/index.ts' }),
        JSON.stringify({ type: 'function_call_end', call_id: callId }),
      ].join('\n')

      expect(evaluateBridge(call(42))).toEqual([
        { id: '42', name: 'read_file', input: { path: 'src/index.ts' } },
      ])
    })

    test('does not recognize a JSONL call closed with a different call ID', () => {
      const text = [
        JSON.stringify({ type: 'function_call_start', name: 'read_file', call_id: 42 }),
        JSON.stringify({ type: 'parameter', key: 'path', value: 'src/index.ts' }),
        JSON.stringify({ type: 'function_call_end', call_id: 43 }),
      ].join('\n')

      expect(evaluateBridge(text)).toEqual([])
    })
  })
})
