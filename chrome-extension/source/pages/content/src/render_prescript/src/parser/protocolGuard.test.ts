import { describe, expect, test } from 'bun:test';

(globalThis as any).window = {
  location: { href: 'https://arena.ai/c/test-conversation' },
};

const { isQuotedProtocolBlock } = await import('./protocolGuard');
const { containsFunctionCalls } = await import('./functionParser');

const asBlock = (content: string, closest: (selector: string) => unknown = () => null) =>
  ({
    closest,
    getAttribute: () => null,
    hasAttribute: () => false,
    id: '',
    querySelector: () => null,
    textContent: content,
  }) as unknown as HTMLElement;

const jsonlCall = (parameterValue: string, callId = 'call-7') =>
  [
    JSON.stringify({ type: 'function_call_start', name: 'edit_file', call_id: callId }),
    JSON.stringify({ type: 'description', text: 'Patch the observer guard' }),
    JSON.stringify({ type: 'parameter', key: 'oldText', value: parameterValue }),
    JSON.stringify({ type: 'function_call_end', call_id: callId }),
  ].join('\n');

describe('isQuotedProtocolBlock', () => {
  test('is false for plain text and for a live call without markers', () => {
    expect(isQuotedProtocolBlock('')).toBe(false);
    expect(isQuotedProtocolBlock(null)).toBe(false);
    expect(isQuotedProtocolBlock('just some code: const a = 1;')).toBe(false);
    expect(isQuotedProtocolBlock(jsonlCall('const x = 1;'))).toBe(false);
  });

  test('treats a result wrapper as quoted, even when it embeds a live-looking call', () => {
    const wrapped = `<function_result call_id="1">\n${jsonlCall('x')}\n</function_result>`;
    expect(isQuotedProtocolBlock(wrapped)).toBe(true);
  });

  test('sees the wrapper through a language label / copy button prefix', () => {
    expect(isQuotedProtocolBlock('xml\nCopy\n<function_result call_id="2">ok</function_result>')).toBe(true);
  });

  test('treats neutralised historical calls as quoted, including a truncated marker', () => {
    expect(isQuotedProtocolBlock('{"type":"historical_call_start","name":"x","call_id":1}')).toBe(true);
    expect(isQuotedProtocolBlock('{"type":"historical_ca')).toBe(true);
  });

  test('treats bracketed historical labels as quoted', () => {
    expect(isQuotedProtocolBlock('[HISTÓRICO function_result call_id=3]')).toBe(true);
    expect(isQuotedProtocolBlock('[HISTORICO function_result call_id=3]')).toBe(true);
    expect(isQuotedProtocolBlock('[HISTORIAL_FUNCTION_RESULT call_id="3"]')).toBe(true);
  });

  test('keeps a live call live when its parameters merely mention the markers', () => {
    const mentions = [
      "if (raw.includes('<function_result')) continue;",
      "raw.includes('</function_result>')",
      'content.includes("historical_call_start")',
      '{"type":"historical_call_start"}',
      '[HISTÓRICO function_result',
    ];
    for (const value of mentions) {
      expect(isQuotedProtocolBlock(jsonlCall(value))).toBe(false);
    }
  });
});

describe('containsFunctionCalls with protocol markers', () => {
  test('recognises a live JSONL call that patches the function_result guard', () => {
    const info = containsFunctionCalls(asBlock(jsonlCall("if (rawText.includes('<function_result')) continue;")));
    expect(info.hasFunctionCalls).toBe(true);
    expect(info.isComplete).toBe(true);
    expect(info.detectedBlockType).toBe('json');
  });

  test('recognises a live JSONL call that mentions historical_call_start', () => {
    const info = containsFunctionCalls(asBlock(jsonlCall('content.includes("historical_call_start")')));
    expect(info.hasFunctionCalls).toBe(true);
    expect(info.isComplete).toBe(true);
  });

  test('recognises a live XML call whose parameter mentions function_result', () => {
    const xml = [
      '<function_calls>',
      '<invoke name="edit_file" call_id="9">',
      '<parameter name="oldText">raw.includes(\'<function_result\')</parameter>',
      '</invoke>',
      '</function_calls>',
    ].join('\n');
    const info = containsFunctionCalls(asBlock(xml));
    expect(info.hasFunctionCalls).toBe(true);
    expect(info.isComplete).toBe(true);
    expect(info.detectedBlockType).toBe('antml');
  });

  test('recognises a partially streamed live call whose first parameter already mentions function_result', () => {
    const streaming = [
      '{"type":"function_call_start","name":"edit_file","call_id":"call-8"}',
      '{"type":"parameter","key":"oldText","value":"if (raw.includes(\'<function_result',
    ].join('\n');
    const info = containsFunctionCalls(asBlock(streaming));
    expect(info.hasFunctionCalls).toBe(true);
    expect(info.isComplete).toBe(false);
  });

  test('still ignores a result wrapper that quotes a live-looking call', () => {
    const wrapped = `<function_result call_id="1">\n${jsonlCall('x')}\n</function_result>`;
    expect(containsFunctionCalls(asBlock(wrapped)).hasFunctionCalls).toBe(false);
  });

  test('still ignores neutralised historical calls, even when truncated', () => {
    const historical = [
      '{"type":"historical_call_start","name":"edit_file","call_id":"call-1"}',
      '{"type":"parameter","key":"oldText","value":"x"}',
      '{"type":"historical_call_end","call_id":"call-1"}',
    ].join('\n');
    expect(containsFunctionCalls(asBlock(historical)).hasFunctionCalls).toBe(false);
    expect(containsFunctionCalls(asBlock('{"type":"historical_call_start","name":"edit_fi')).hasFunctionCalls).toBe(false);
  });

  test('still ignores calls rendered inside user messages or result containers', () => {
    const insideUserMessage = asBlock(jsonlCall('x'), selector => (selector.includes('user') ? {} : null));
    expect(containsFunctionCalls(insideUserMessage).hasFunctionCalls).toBe(false);
  });

  test('still recognises an ordinary call without any markers (control)', () => {
    const info = containsFunctionCalls(asBlock(jsonlCall('const x = 1;')));
    expect(info.hasFunctionCalls).toBe(true);
    expect(info.isComplete).toBe(true);
  });
});
