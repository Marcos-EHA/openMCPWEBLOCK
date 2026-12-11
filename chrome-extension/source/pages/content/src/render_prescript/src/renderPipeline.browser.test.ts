import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';

/**
 * End-to-end regression for call RECOGNITION: the real parser, mutation observer, stream observer and card
 * renderer (no stubs) run in headless Chrome against a response that arrives token by token, exactly as a
 * chat host streams it. Only the extension APIs that do not exist on a plain page are shimmed.
 *
 * Original failure: a live call whose parameter text merely mentioned `<function_result` (e.g. an edit_file
 * call patching the extension's own guards) got its card stuck in "loading" forever, with no Execute button.
 */

let browser: Browser;
let page: Page;
let server: ReturnType<typeof Bun.serve>;
let temporary: string;
let bundle: string;
let url: string;
let pageErrors: string[] = [];
let consoleLines: string[] = [];

beforeAll(async () => {
  const chrome = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(candidate => candidate && existsSync(candidate));
  if (!chrome) throw new Error('Chrome executable unavailable for the render pipeline regression test.');

  temporary = mkdtempSync(join(tmpdir(), 'openmcp-pipeline-'));
  const observerPath = fileURLToPath(new URL('./observer/mutationObserver.ts', import.meta.url));
  const configPath = fileURLToPath(new URL('./core/config.ts', import.meta.url));
  const entry = join(temporary, 'entry.ts');
  writeFileSync(entry, `
    import { initializeObserver } from ${JSON.stringify(observerPath)};
    import { CONFIG, getConfig } from ${JSON.stringify(configPath)};
    (window as any).__start = initializeObserver;
    (window as any).__rendererConfig = CONFIG;
    (window as any).__getRendererConfig = getConfig;
  `);
  // The real module graph uses import.meta, so it is bundled and loaded as an ES module.
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' });
  if (!built.success) throw new Error(built.logs.map(log => log.message).join('\n'));
  bundle = await built.outputs[0]!.text();

  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('<!doctype html><main id="chat"></main>', { headers: { 'content-type': 'text/html' } }),
  });
  url = `http://127.0.0.1:${server.port}/c/test`;
  browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check'],
  });
  page = await browser.newPage();
  page.on('pageerror', error => pageErrors.push(String(error)));
  page.on('console', message => consoleLines.push(`[${message.type()}] ${message.text()}`));
  await page.evaluateOnNewDocument(() => {
    const noop = () => {};
    (window as any).chrome = {
      runtime: { id: 'test', sendMessage: noop, onMessage: { addListener: noop, removeListener: noop }, getURL: (path: string) => path },
      storage: {
        local: { get: (_keys: unknown, callback?: (result: object) => void) => (callback ? callback({}) : Promise.resolve({})), set: noop },
        onChanged: { addListener: noop },
      },
    };
  });
}, 60000);

beforeEach(async () => {
  pageErrors = [];
  consoleLines = [];
  await page.goto(url);
  await page.addScriptTag({ content: bundle, type: 'module' });
  await page.waitForFunction(() => Boolean((window as any).__start), { timeout: 10000 });
  await page.evaluate(() => {
    Object.assign(
      (window as any).__rendererConfig,
      (window as any).__getRendererConfig('https://use.ai/'),
    );
    (window as any).__start();
  });
});

afterAll(async () => {
  await browser?.close();
  await server?.stop(true);
  if (temporary) rmSync(temporary, { recursive: true, force: true });
});

/** Streams `lines` into a code block, each line in two chunks, then reports the settled card state. */
const streamCall = (lines: string[], wrapperHtml = '<div data-message-author-role="assistant">%PRE%</div>') =>
  page.evaluate(
    async (rawLines, wrapper) => {
      const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      const chat = document.getElementById('chat')!;
      chat.innerHTML = wrapper.replace('%PRE%', '<pre id="src"><code id="code"></code></pre>');
      const text = document.createTextNode('');
      document.getElementById('code')!.appendChild(text);
      let streamed = '';
      for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i]!;
        const middle = Math.floor(line.length / 2);
        streamed += line.slice(0, middle);
        text.data = streamed;
        await wait(200);
        streamed += line.slice(middle) + (i < rawLines.length - 1 ? '\n' : '');
        text.data = streamed;
        await wait(200);
      }
      await wait(1200);
      const card = document.querySelector('.function-block');
      return {
        cards: document.querySelectorAll('.function-block').length,
        loading: card?.classList.contains('function-loading') ?? null,
        hasExecute: Boolean(card?.querySelector('.execute-button')),
        sourceHidden: (document.getElementById('src') as HTMLElement).style.display === 'none',
      };
    },
    lines,
    wrapperHtml,
  );

const streamPlainAssistantCall = (lines: string[]) =>
  page.evaluate(async rawLines => {
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const chat = document.getElementById('chat')!;
    chat.innerHTML = '<div id="src" class="model-response-text"></div>';
    const text = document.createTextNode('');
    document.getElementById('src')!.appendChild(text);
    let streamed = '';
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i]!;
      const middle = Math.floor(line.length / 2);
      streamed += line.slice(0, middle);
      text.data = streamed;
      await wait(200);
      streamed += line.slice(middle) + (i < rawLines.length - 1 ? '\n' : '');
      text.data = streamed;
      await wait(200);
    }
    await wait(1200);
    const card = document.querySelector('.function-block');
    return {
      cards: document.querySelectorAll('.function-block').length,
      loading: card?.classList.contains('function-loading') ?? null,
      hasExecute: Boolean(card?.querySelector('.execute-button')),
      sourceHidden: (document.getElementById('src') as HTMLElement).style.display === 'none',
    };
  }, lines);

const renderSingleLineCall = (lines: string[]) =>
  page.evaluate(
    async rawLines => {
      const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      const chat = document.getElementById('chat')!;
      chat.innerHTML = '<div data-message-author-role="assistant"><pre id="src"><code id="code"></code></pre></div>';
      document.getElementById('code')!.textContent = rawLines.join('');
      await wait(1200);
      const card = document.querySelector('.function-block');
      return {
        cards: document.querySelectorAll('.function-block').length,
        loading: card?.classList.contains('function-loading') ?? null,
        hasExecute: Boolean(card?.querySelector('.execute-button')),
        resultCallId: card?.querySelector('.function-results-panel[data-call-id]')?.getAttribute('data-call-id') ?? null,
        sourceHidden: (document.getElementById('src') as HTMLElement).style.display === 'none',
      };
    },
    lines,
  );

const callLines = (parameterValue: string, callId = 'c1') => [
  JSON.stringify({ type: 'function_call_start', name: 'edit_file', call_id: callId }),
  JSON.stringify({ type: 'description', text: 'Patch the guard' }),
  JSON.stringify({ type: 'parameter', key: 'oldText', value: parameterValue }),
  JSON.stringify({ type: 'parameter', key: 'path', value: 'C:\\\\project\\\\guard.ts' }),
  JSON.stringify({ type: 'function_call_end', call_id: callId }),
];

const quietConsole = () => consoleLines.filter(line => line.startsWith('[warning]') || line.startsWith('[error]'));

describe('call recognition, end to end', () => {
  it('recognizes a streamed call in Use AI assistant text without a pre/code wrapper', async () => {
    const result = await streamPlainAssistantCall(callLines('const x = 1;'));
    expect(result).toEqual({ cards: 1, loading: false, hasExecute: true, sourceHidden: true });
    expect(pageErrors).toEqual([]);
    expect(quietConsole()).toEqual([]);
  }, 30000);

  it('adds an execute button when Use AI concatenates JSONL events onto one line', async () => {
    const result = await renderSingleLineCall(callLines('const x = 1;'));
    expect(result).toEqual({ cards: 1, loading: false, hasExecute: true, resultCallId: 'c1', sourceHidden: true });
    expect(pageErrors).toEqual([]);
    expect(quietConsole()).toEqual([]);
  }, 30000);

  it('completes a streamed call whose parameter mentions <function_result', async () => {
    const result = await streamCall(callLines("if (rawText.includes('<function_result')) continue;"));
    expect(result).toEqual({ cards: 1, loading: false, hasExecute: true, sourceHidden: true });
    expect(pageErrors).toEqual([]);
    expect(quietConsole()).toEqual([]);
  }, 30000);

  it('completes a streamed call whose parameter mentions historical_call_start', async () => {
    const result = await streamCall(callLines('if (content.includes("historical_call_start")) return;'));
    expect(result).toEqual({ cards: 1, loading: false, hasExecute: true, sourceHidden: true });
    expect(pageErrors).toEqual([]);
  }, 30000);

  it('completes a streamed call inside a container the host page tagged with its own data-block-id', async () => {
    const result = await streamCall(callLines('const x = 1;'), '<section data-block-id="host-owned">%PRE%</section>');
    expect(result).toEqual({ cards: 1, loading: false, hasExecute: true, sourceHidden: true });
  }, 30000);

  it('never renders a result wrapper that quotes a call', async () => {
    const wrapped = ['<function_result call_id="9">', ...callLines('x', 'c9'), '</function_result>'];
    const result = await streamCall(wrapped);
    expect(result).toEqual({ cards: 0, loading: null, hasExecute: false, sourceHidden: false });
    expect(pageErrors).toEqual([]);
  }, 30000);
});
