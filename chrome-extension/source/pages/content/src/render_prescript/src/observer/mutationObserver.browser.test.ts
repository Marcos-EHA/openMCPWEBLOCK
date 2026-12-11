import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';

/**
 * DOM regression tests for checkForUnprocessedFunctionCalls, run in real Chrome so that selector
 * semantics (closest, attribute selectors, previousElementSibling) are the browser's own.
 *
 * The REAL parser decides what is a call. Only the heavy collaborators (card renderer, stream observer,
 * logger, ...) are replaced by tiny stubs, so these tests exercise the observer loop in isolation.
 */

let browser: Browser;
let page: Page;
let server: ReturnType<typeof Bun.serve>;
let temporary: string;
let bundle: string;
let url: string;

const fixture = '<!doctype html><main id="chat"></main>';

beforeAll(async () => {
  const chrome = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(candidate => candidate && existsSync(candidate));
  if (!chrome) throw new Error('Chrome executable unavailable for the isolated observer DOM regression test.');

  temporary = mkdtempSync(join(tmpdir(), 'openmcp-observer-'));
  const observerPath = fileURLToPath(new URL('./mutationObserver.ts', import.meta.url));
  const parserPath = fileURLToPath(new URL('../parser/functionParser.ts', import.meta.url));

  const stubs: Record<string, string> = {
    logger: `
      const sink: unknown[] = ((window as any).__logged = (window as any).__logged || []);
      export const createLogger = (name: string) => ({
        debug() {}, info() {}, warn() {},
        error: (...args: unknown[]) => { sink.push({ name, args: args.map(String) }); },
      });
    `,
    diagnostics: 'export const recordExecutionDiagnostic = () => {};',
    utils: 'export const debounce = (fn: (...a: unknown[]) => unknown) => fn;',
    components: 'export const stabilizeBlock = () => {}; export const unstabilizeBlock = () => {};',
    stream: `
      export const monitored: string[] = ((window as any).__monitored = []);
      export const monitorNode = (_element: Element, id: string) => { monitored.push(id); };
      export const streamingObservers = new Map();
      export const updateQueue = new Map();
      export const streamingLastUpdated = new Map();
      export const completedStreams = new Set();
      export const startProgressiveUpdates = () => {};
      export const getActiveStreamIntervalCount = () => 0;
    `,
    stalled: `
      export const preExistingIncompleteBlocks = new Set();
      export const startStalledStreamDetection = () => {};
      export const stopStalledStreamDetection = () => {};
    `,
    // Mimics the renderFunctionCall contract: true + a sibling .function-block when the REAL parser
    // finds a call, false otherwise. Elements flagged data-boom throw, to prove one bad node is isolated.
    renderer: `
      import { containsFunctionCalls } from ${JSON.stringify(parserPath)};
      export const processedElements = new WeakSet<Element>();
      export const renderedFunctionBlocks = new Map();
      export const renderFunctionCall = (block: HTMLElement) => {
        if (block.hasAttribute('data-boom')) throw new Error('boom');
        if (!containsFunctionCalls(block).hasFunctionCalls) return false;
        const blockId = block.getAttribute('data-block-id') || 'generated';
        block.setAttribute('data-block-id', blockId);
        processedElements.add(block);
        block.style.display = 'none';
        if (!block.previousElementSibling?.classList.contains('function-block')) {
          const card = document.createElement('div');
          card.className = 'function-block';
          card.setAttribute('data-block-id', blockId);
          block.parentNode!.insertBefore(card, block);
        }
        return true;
      };
    `,
  };
  const stubPaths: Record<string, string> = {};
  for (const [name, source] of Object.entries(stubs)) {
    stubPaths[name] = join(temporary, `stub-${name}.ts`);
    writeFileSync(stubPaths[name]!, source);
  }

  const entry = join(temporary, 'entry.ts');
  writeFileSync(entry, `import * as observer from ${JSON.stringify(observerPath)}; (window as any).__observer = observer;`);

  const replacements: Array<[RegExp, string]> = [
    [/^@extension\/shared\/lib\/logger$/, stubPaths.logger!],
    [/^@extension\/shared\/lib\/execution-diagnostics$/, stubPaths.diagnostics!],
    [/^\.\.\/utils\/index$/, stubPaths.utils!],
    [/^\.\.\/renderer\/components$/, stubPaths.components!],
    [/^\.\.\/renderer\/index$/, stubPaths.renderer!],
    [/^\.\/streamObserver$/, stubPaths.stream!],
    [/^\.\/stalledStreamHandler$/, stubPaths.stalled!],
  ];
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'iife',
    plugins: [
      {
        name: 'stub-heavy-observer-collaborators',
        setup(build) {
          build.onResolve({ filter: /.*/ }, args => {
            const hit = replacements.find(([pattern]) => pattern.test(args.path));
            return hit ? { path: hit[1] } : undefined;
          });
        },
      },
    ],
  });
  if (!built.success) throw new Error(built.logs.map(log => log.message).join('\n'));
  bundle = await built.outputs[0]!.text();

  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(fixture, { headers: { 'content-type': 'text/html' } }) });
  url = `http://127.0.0.1:${server.port}/c/test`;
  browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check'],
  });
  page = await browser.newPage();
}, 60000);

beforeEach(async () => {
  await page.goto(url);
  await page.addScriptTag({ content: bundle });
});

afterAll(async () => {
  await browser?.close();
  await server?.stop(true);
  if (temporary) rmSync(temporary, { recursive: true, force: true });
});

/** Runs inside the page. Builds a chat fixture from helpers shared by every scenario. */
const scenario = <T>(body: (helpers: {
  observer: { checkForUnprocessedFunctionCalls: () => number };
  chat: HTMLElement;
  call: (value: string, id: string) => string;
  esc: (text: string) => string;
  cards: () => number;
  logged: () => number;
}) => T): Promise<T> =>
  page.evaluate(`(${body.toString()})((() => {
    const chat = document.getElementById('chat');
    const esc = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const call = (value, id) => [
      JSON.stringify({ type: 'function_call_start', name: 'edit_file', call_id: id }),
      JSON.stringify({ type: 'parameter', key: 'oldText', value }),
      JSON.stringify({ type: 'function_call_end', call_id: id }),
    ].join('\\n');
    return {
      observer: window.__observer,
      chat,
      call,
      esc,
      cards: () => document.querySelectorAll('.function-block').length,
      logged: () => window.__logged.length,
    };
  })())`) as Promise<T>;

describe('checkForUnprocessedFunctionCalls DOM regression', () => {
  it('renders a live call that merely mentions <function_result>, but not a result wrapper quoting a call', async () => {
    const result = await scenario(({ observer, chat, call, esc, cards }) => {
      const wrapper = '<function_result call_id="1">\n' + call('x', 'c2') + '\n</function_result>';
      chat.innerHTML = '<div><pre id="live">' + esc(call("raw.includes('<function_result')", 'c1')) + '</pre><pre id="wrapped">' + esc(wrapper) + '</pre></div>';
      observer.checkForUnprocessedFunctionCalls();
      observer.checkForUnprocessedFunctionCalls();
      const live = document.getElementById('live')!;
      const wrapped = document.getElementById('wrapped')!;
      return {
        cards: cards(),
        liveHasCard: Boolean(live.previousElementSibling?.classList.contains('function-block')),
        wrappedHasCard: Boolean(wrapped.previousElementSibling?.classList.contains('function-block')),
        wrappedLeakedId: wrapped.hasAttribute('data-block-id'),
      };
    });
    expect(result).toEqual({ cards: 1, liveHasCard: true, wrappedHasCard: false, wrappedLeakedId: false });
  });

  it('is not blanked out by a host page that tags its own containers with data-block-id', async () => {
    const result = await scenario(({ observer, chat, call, esc, cards }) => {
      chat.innerHTML = '<section data-block-id="host-owned"><pre id="inside">' + esc(call('x', 'c3')) + '</pre></section>';
      observer.checkForUnprocessedFunctionCalls();
      return { cards: cards() };
    });
    expect(result).toEqual({ cards: 1 });
  });

  it('does not leave an invented data-block-id on code that is not a call', async () => {
    const result = await scenario(({ observer, chat }) => {
      chat.innerHTML = '<div><pre id="plain">this is just a long block of plain text, certainly not a call</pre><code id="inline">inline code, not a call either</code></div>';
      observer.checkForUnprocessedFunctionCalls();
      return {
        plain: document.getElementById('plain')!.hasAttribute('data-block-id'),
        inline: document.getElementById('inline')!.hasAttribute('data-block-id'),
      };
    });
    expect(result).toEqual({ plain: false, inline: false });
  });

  it('isolates a node that throws so later (newest) calls are still rendered, and reports it once', async () => {
    const result = await scenario(({ observer, chat, call, esc, cards, logged }) => {
      chat.innerHTML = '<div><pre id="boom" data-boom="1">' + esc(call('x', 'c4')) + '</pre><pre id="later">' + esc(call('y', 'c5')) + '</pre></div>';
      let threw = false;
      try {
        observer.checkForUnprocessedFunctionCalls();
        observer.checkForUnprocessedFunctionCalls();
      } catch {
        threw = true;
      }
      const later = document.getElementById('later')!;
      return { threw, cards: cards(), laterHasCard: Boolean(later.previousElementSibling?.classList.contains('function-block')), reports: logged() };
    });
    expect(result).toEqual({ threw: false, cards: 1, laterHasCard: true, reports: 1 });
  });

  it('does not render a second card for a source nested inside an already rendered source', async () => {
    const result = await scenario(({ observer, chat, call, esc, cards }) => {
      chat.innerHTML = '<div id="host"><pre id="outer">' + esc(call('x', 'c6')) + '</pre></div>';
      observer.checkForUnprocessedFunctionCalls();
      // A nested copy of the same content inside the rendered source (a wrapper re-render) is owned already.
      document.getElementById('outer')!.insertAdjacentHTML('beforeend', '<pre id="inner">' + esc(call('x', 'c6')) + '</pre>');
      observer.checkForUnprocessedFunctionCalls();
      return { cards: cards(), innerHasCard: Boolean(document.getElementById('inner')!.previousElementSibling?.classList.contains('function-block')) };
    });
    expect(result).toEqual({ cards: 1, innerHasCard: false });
  });
});
