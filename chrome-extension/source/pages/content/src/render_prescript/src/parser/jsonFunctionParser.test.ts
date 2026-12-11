import { describe, expect, test } from 'bun:test';

(globalThis as any).window = {
  location: { href: 'https://chatgpt.com/c/test-conversation' },
};

const { CONFIG } = await import('../core/config');
const {
  containsJSONFunctionCalls,
  extractJSONFunctionInfo,
  extractJSONParameters,
} = await import('./jsonFunctionParser');

describe('ChatGPT function block selectors', () => {
  test('observes code elements as well as pre elements', () => {
    expect(CONFIG.targetSelectors).toEqual(['pre', 'code']);
    expect(CONFIG.streamingContainerSelectors).toEqual(['pre', 'code']);
  });
});

describe('extractJSONFunctionInfo', () => {
  test('recognizes the reported no-argument Chrome pages call as complete metadata', () => {
    const content = [
      '{"type":"function_call_start","name":"chrome-devtools-mcp.list_pages","call_id":1}',
      '{"type":"description","text":"Consultar las pestañas abiertas de Chrome para comprobar la conexión con SuperAssistant."}',
      '{"type":"function_call_end","call_id":1}',
    ].join('\n');

    expect(extractJSONFunctionInfo(content)).toEqual({
      functionName: 'chrome-devtools-mcp.list_pages',
      callId: '1',
      description: 'Consultar las pestañas abiertas de Chrome para comprobar la conexión con SuperAssistant.',
    });
    expect(extractJSONParameters(content)).toEqual({});
  });
});

describe('containsJSONFunctionCalls', () => {
  const parse = (content: string) =>
    containsJSONFunctionCalls({
      closest: () => null,
      getAttribute: () => null,
      hasAttribute: () => false,
      id: '',
      querySelector: () => null,
      textContent: content,
    } as unknown as HTMLElement);

  test('does not complete a call when the end identifier differs from the start', () => {
    const content = [
      '{"type":"function_call_start","name":"Bash","call_id":"call-1"}',
      '{"type":"function_call_end","call_id":"call-2"}',
    ].join('\n');

    const info = parse(content);

    expect(info.hasFunctionCalls).toBe(true);
    expect(info.hasClosingTags).toBe(false);
    expect(info.isComplete).toBe(false);
  });

  test('completes a call when the start and end identifiers match', () => {
    const content = [
      '{"type":"function_call_start","name":"Bash","call_id":"call-1"}',
      '{"type":"function_call_end","call_id":"call-1"}',
    ].join('\n');

    expect(parse(content).isComplete).toBe(true);
  });

  test('ignores normal TypeScript code blocks mentioning type: and unquoted parameter', () => {
    const tsCode = [
      'interface Config {',
      '  type: string;',
      '  // optional parameter for timeout',
      '}',
    ].join('\n');

    const info = parse(tsCode);
    expect(info.hasFunctionCalls).toBe(false);
    expect(info.isComplete).toBe(false);
  });
});

describe('extractJSONParameters', () => {
  test('preserves the command parameter from the documented JSONL format', () => {
    const content = [
      '{"type":"function_call_start","name":"Bash","call_id":"call-15"}',
      '{"type":"parameter","key":"command","value":"Get-Location"}',
      '{"type":"function_call_end","call_id":"call-15"}',
    ].join('\n');

    expect(extractJSONParameters(content)).toEqual({ command: 'Get-Location' });
  });

  test('keeps independent parameters from separate JSONL lines', () => {
    const content = [
      '{"type":"function_call_start","name":"Bash","call_id":"call-16"}',
      '{"type":"parameter","key":"command","value":"Get-Location"}',
      '{"type":"parameter","key":"cwd","value":"C:\\\\project"}',
      '{"type":"function_call_end","call_id":"call-16"}',
    ].join('\n');

    expect(extractJSONParameters(content)).toEqual({
      command: 'Get-Location',
      cwd: 'C:\\project',
    });
  });
  test('preserves parameters containing braces in both multi-line and single-line streams', () => {
    const singleLine = [
      JSON.stringify({ type: 'function_call_start', name: 'Bash', call_id: 99 }),
      JSON.stringify({ type: 'description', text: 'Test braces' }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'node -e if(true){console.log(1)}' }),
      JSON.stringify({ type: 'function_call_end', call_id: 99 }),
    ].join(' ');
    const info = extractJSONFunctionInfo(singleLine);
    const params = extractJSONParameters(singleLine);
    expect(info.functionName).toBe('Bash');
    expect(info.callId).toBe('99');
    expect(info.description).toBe('Test braces');
    expect(params.command).toBe('node -e if(true){console.log(1)}');
  });
});
