import { afterEach, describe, expect, test } from 'bun:test';

import { beforeEach } from 'bun:test';

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  writable: true,
  value: {
    location: {
      href: 'https://chatgpt.com/c/test-conversation',
      hostname: 'chatgpt.com',
    },
    addEventListener() {},
  },
});

const { CONFIG } = await import('../core/config');
const { getActiveStreamIntervalCount, monitorNode, streamingObservers } = await import('./streamObserver');
const { checkForUnprocessedFunctionCalls } = await import('./mutationObserver');
const { checkStalledStreams } = await import('./stalledStreamHandler');

const originalDebug = CONFIG.debug;
const originalTargetSelectors = [...CONFIG.targetSelectors];
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
const originalMutationObserver = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver');

describe('monitorNode interval lifecycle', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: {
          href: 'https://chatgpt.com/c/test-conversation',
          hostname: 'chatgpt.com',
        },
        addEventListener() {},
      },
    });
  });

  afterEach(() => {
    CONFIG.debug = originalDebug;
    CONFIG.targetSelectors = [...originalTargetSelectors];
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      Reflect.deleteProperty(globalThis, 'window');
    }
    if (originalDocument) {
      Object.defineProperty(globalThis, 'document', originalDocument);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
    if (originalMutationObserver) {
      Object.defineProperty(globalThis, 'MutationObserver', originalMutationObserver);
    } else {
      Reflect.deleteProperty(globalThis, 'MutationObserver');
    }
  });

  test('cleans up its interval once a JSONL function call is complete', async () => {
    CONFIG.debug = false;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        body: { contains: () => true },
        querySelector: () => null,
      },
    });
    let disconnected = false;
    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      value: class {
        observe() {}
        disconnect() {
          disconnected = true;
        }
      },
    });

    const node = {
      tagName: 'PRE',
      textContent: [
        '{"type":"function_call_start","name":"Bash","call_id":"interval-test"}',
        '{"type":"parameter","key":"command","value":"echo test"}',
        '{"type":"function_call_end","call_id":"interval-test"}',
      ].join('\n'),
      setAttribute() {},
    } as unknown as HTMLElement;

    monitorNode(node, 'complete-jsonl-block');
    expect(getActiveStreamIntervalCount()).toBe(1);
    expect(streamingObservers.has('complete-jsonl-block')).toBe(true);

    await new Promise(resolve => setTimeout(resolve, 1100));

    expect(getActiveStreamIntervalCount()).toBe(0);
    expect(disconnected).toBe(true);
    expect(streamingObservers.has('complete-jsonl-block')).toBe(false);
  });

  test('keeps monitoring incomplete calls until their source node is detached', async () => {
    CONFIG.debug = false;
    let nodeIsConnected = true;
    let disconnected = false;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        body: { contains: () => nodeIsConnected },
        querySelector: () => null,
      },
    });
    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      value: class {
        observe() {}
        disconnect() {
          disconnected = true;
        }
      },
    });

    const node = {
      tagName: 'PRE',
      textContent: '{"type":"function_call_start","name":"Bash","call_id":"incomplete-test"}',
      setAttribute() {},
    } as unknown as HTMLElement;

    monitorNode(node, 'incomplete-jsonl-block');
    await new Promise(resolve => setTimeout(resolve, 1100));

    expect(getActiveStreamIntervalCount()).toBe(1);
    expect(streamingObservers.has('incomplete-jsonl-block')).toBe(true);

    nodeIsConnected = false;
    await new Promise(resolve => setTimeout(resolve, 1100));

    expect(getActiveStreamIntervalCount()).toBe(0);
    expect(disconnected).toBe(true);
    expect(streamingObservers.has('incomplete-jsonl-block')).toBe(false);
  });

  test('caches completed function-block cards and unchanged non-function <pre> elements across scan passes', () => {
    CONFIG.debug = false;
    CONFIG.targetSelectors = ['pre'];
    let executeButtonQueries = 0;
    let nonFunctionClosestCalls = 0;

    const completedCard = {
      classList: {
        contains: (cls: string) => cls === 'function-block',
      },
      querySelector: (sel: string) => {
        if (sel === '.execute-button') executeButtonQueries++;
        return {};
      },
    } as unknown as Element;

    const renderedPre = {
      tagName: 'PRE',
      textContent: '{"type":"function_call_start","name":"Read","call_id":1}\n{"type":"function_call_end","call_id":1}',
      previousElementSibling: completedCard,
      parentElement: { closest: () => null },
      closest: () => null,
      hasAttribute: () => false,
      getAttribute: () => 'block-rendered-1',
    } as unknown as HTMLElement;

    const normalCodePre = {
      tagName: 'PRE',
      textContent: 'const x = 42;\nconsole.log(x);',
      previousElementSibling: null,
      parentElement: {
        closest: () => {
          nonFunctionClosestCalls++;
          return null;
        },
      },
      closest: () => {
        nonFunctionClosestCalls++;
        return null;
      },
      querySelector: () => null,
      hasAttribute: () => false,
      getAttribute: () => null,
    } as unknown as HTMLElement;

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        body: { contains: () => true },
        querySelectorAll: (sel: string) => (sel === 'pre' ? [renderedPre, normalCodePre] : []),
        querySelector: () => null,
        dispatchEvent: () => true,
      },
    });

    checkForUnprocessedFunctionCalls();
    expect(executeButtonQueries).toBe(1);
    const firstPassClosest = nonFunctionClosestCalls;
    expect(firstPassClosest).toBeGreaterThan(0);

    // Second pass with unchanged DOM must hit WeakSet/WeakMap caches with 0 extra DOM queries
    checkForUnprocessedFunctionCalls();
    expect(executeButtonQueries).toBe(1);
    expect(nonFunctionClosestCalls).toBe(firstPassClosest);

    // Stalled stream check should also cache unchanged non-function <pre> elements after first pass
    let stalledClosestCalls = 0;
    const stalledPre = {
      tagName: 'PRE',
      textContent: 'function hello() { return true; }',
      hasAttribute: () => false,
      getAttribute: () => null,
      closest: () => {
        stalledClosestCalls++;
        return null;
      },
    } as unknown as HTMLElement;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        body: { contains: () => true },
        querySelectorAll: () => [stalledPre],
        querySelector: () => null,
        dispatchEvent: () => true,
      },
    });

    checkStalledStreams();
    expect(stalledClosestCalls).toBe(1);
    checkStalledStreams();
    expect(stalledClosestCalls).toBe(1);

    // Historical <pre> blocks before the last 5 must never have their textContent read by checkStalledStreams
    let oldPreTextReads = 0;
    const oldPre = {
      tagName: 'PRE',
      get textContent() {
        oldPreTextReads++;
        return 'const oldBlock = 1;';
      },
      hasAttribute: () => false,
      getAttribute: () => null,
      closest: () => null,
    } as unknown as HTMLElement;
    const tailPres = Array.from({ length: 5 }, (_, idx) => ({
      tagName: 'PRE',
      textContent: `const tailBlock = ${idx};`,
      hasAttribute: () => false,
      getAttribute: () => null,
      closest: () => null,
    })) as unknown as HTMLElement[];
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        body: { contains: () => true },
        querySelectorAll: () => [oldPre, ...tailPres],
        querySelector: () => null,
        dispatchEvent: () => true,
      },
    });
    checkStalledStreams();
    expect(oldPreTextReads).toBe(0);
  });
});
