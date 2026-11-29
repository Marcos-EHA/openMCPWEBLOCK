import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';

/**
 * Real-browser differential test for collectTailTextElements. Its answer must equal the exhaustive query it replaced
 * (`querySelectorAll('pre, code, p, li')` + slice(-n)) on every DOM shape, and it must not do the exhaustive work.
 */

type Options = { count?: number; budget?: number };

// Runs inside the page. `__check` compares the helper with the oracle (elements are identified by their document-order index);
// `__work` counts the traversal the helper performs.
const HARNESS = `
(() => {
  const root = () => document.getElementById('root');
  window.__check = (html, options) => {
    root().innerHTML = html;
    const all = Array.from(root().querySelectorAll('*'));
    const ids = elements => elements.map(element => all.indexOf(element));
    const count = (options && options.count) || 12;
    const expected = ids(Array.from(root().querySelectorAll('pre, code, p, li')).slice(-count));
    const actual = ids(window.__tail.collectTailTextElements(root(), options));
    return { expected, actual };
  };
  // The root is a <li> (it matches the selector); the oracle excludes it, so the helper must too.
  window.__checkMatchingRoot = () => {
    const host = document.createElement('div');
    host.innerHTML = '<ul><li id="matching-root"><p>a</p><span>b</span><p>c</p></li></ul>';
    document.body.appendChild(host);
    try {
      const matching = host.querySelector('#matching-root');
      const all = Array.from(host.querySelectorAll('*'));
      const ids = elements => elements.map(element => all.indexOf(element));
      const expected = ids(Array.from(matching.querySelectorAll('pre, code, p, li')).slice(-12));
      const actual = ids(window.__tail.collectTailTextElements(matching));
      return { expected, actual };
    } finally {
      host.remove();
    }
  };
  window.__work = (html, options) => {
    root().innerHTML = html;
    let previousNodeCalls = 0;
    let exhaustiveQueries = 0;
    const originalPrevious = TreeWalker.prototype.previousNode;
    const originalQuery = Element.prototype.querySelectorAll;
    TreeWalker.prototype.previousNode = function () {
      previousNodeCalls++;
      return originalPrevious.call(this);
    };
    Element.prototype.querySelectorAll = function (selector) {
      if (selector === 'pre, code, p, li') exhaustiveQueries++;
      return originalQuery.call(this, selector);
    };
    try {
      window.__tail.collectTailTextElements(root(), options);
    } finally {
      TreeWalker.prototype.previousNode = originalPrevious;
      Element.prototype.querySelectorAll = originalQuery;
    }
    return { previousNodeCalls, exhaustiveQueries };
  };
})();
`;

let browser: Browser;
let page: Page;
let server: ReturnType<typeof Bun.serve>;
let temporary: string;
let bundle: string;
let url: string;

const check = (html: string, options?: Options) =>
  page.evaluate((h, o) => (window as any).__check(h, o) as { expected: number[]; actual: number[] }, html, options);
const work = (html: string, options?: Options) =>
  page.evaluate(
    (h, o) => (window as any).__work(h, o) as { previousNodeCalls: number; exhaustiveQueries: number },
    html,
    options,
  );

const paragraphs = (n: number) => '<p>text</p>'.repeat(n);
const spans = (n: number) => '<span>t</span>'.repeat(n);

beforeAll(async () => {
  const chrome = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(candidate => candidate && existsSync(candidate));
  if (!chrome) throw new Error('Chrome executable unavailable for the tail text scan browser test.');
  temporary = mkdtempSync(join(tmpdir(), 'openmcp-tail-scan-'));
  const entry = join(temporary, 'entry.ts');
  const source = fileURLToPath(new URL('./tailTextScan.ts', import.meta.url));
  writeFileSync(entry, `import * as tail from ${JSON.stringify(source)}; (window as any).__tail = tail;`);
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' });
  if (!built.success) throw new Error(built.logs.map(log => log.message).join('\n'));
  bundle = await built.outputs[0]!.text();
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('<!doctype html><main id="root"></main>', { headers: { 'content-type': 'text/html' } }),
  });
  url = `http://127.0.0.1:${server.port}/`;
  browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check'],
  });
  page = await browser.newPage();
  await page.goto(url);
  await page.addScriptTag({ content: HARNESS });
  await page.addScriptTag({ content: bundle, type: 'module' });
  await page.waitForFunction(() => (window as any).__tail !== undefined, { timeout: 5000 });
}, 30000);

afterAll(async () => {
  await browser?.close();
  await server?.stop(true);
  if (temporary) rmSync(temporary, { recursive: true, force: true });
});

describe('collectTailTextElements: same answer as the exhaustive query', () => {
  // [name, html, how many elements the oracle must find (guards against a vacuous empty == empty pass), options]
  const shapes: Array<[string, string, number, Options?]> = [
    ['flat paragraphs', paragraphs(500), 12],
    ['fewer elements than the window', paragraphs(5), 5],
    ['exactly the window', paragraphs(12), 12],
    ['one past the window', paragraphs(13), 12],
    ['a smaller window', paragraphs(50), 3, { count: 3 }],
    ['no text elements at all', '<div><span>a</span><b>b</b></div>', 0],
    ['an empty root', '', 0],
    ['list items that contain paragraphs', `<ul>${'<li><p>a</p><p>b</p></li>'.repeat(30)}</ul>`, 12],
    ['repeated turns with a code block each', '<div class="turn"><div><p>a</p><pre><code>x</code></pre></div></div>'.repeat(50), 12],
    ['a highlighted code block inside the default budget', `${paragraphs(20)}<pre><code>${spans(3000)}</code></pre>`, 12],
    ['the newest text elements buried in a deep wrapper chain', `${'<div>'.repeat(300)}${paragraphs(15)}${'</div>'.repeat(300)}`, 12],
    ['non-text elements after the last text element', `${paragraphs(20)}<div><div><span>a</span></div></div><footer><button>b</button></footer>`, 12],
  ];
  for (const [name, html, length, options] of shapes) {
    it(name, async () => {
      const { expected, actual } = await check(html, options);
      expect(expected).toHaveLength(length);
      expect(actual).toEqual(expected);
    });
  }
});

describe('collectTailTextElements: bounded degradation', () => {
  it('falls back to the exhaustive answer when the tail is text-free and larger than the budget', async () => {
    const { expected, actual } = await check(paragraphs(20) + spans(500), { budget: 100 });
    expect(expected).toHaveLength(12);
    expect(actual).toEqual(expected);
  });

  it('returns the newest matches it already found, never older ones, when the budget runs out', async () => {
    // Two paragraphs at the end, then 40 spans, then the rest: the budget (30) ends before the third paragraph.
    const { expected, actual } = await check(paragraphs(20) + spans(40) + paragraphs(2), { budget: 30 });
    expect(actual).toHaveLength(2);
    expect(actual).toEqual(expected.slice(-2));
  });
});

describe('collectTailTextElements: contract at the edges', () => {
  it('never returns the root itself, even when the root matches the selector', async () => {
    const { expected, actual } = await page.evaluate(
      () => (window as any).__checkMatchingRoot() as { expected: number[]; actual: number[] },
    );
    expect(expected).toHaveLength(2);
    expect(actual).toEqual(expected);
  });
});

describe('collectTailTextElements: work done', () => {
  it('stays proportional to the window, not to the conversation', async () => {
    const result = await work(paragraphs(20_000));
    expect(result.exhaustiveQueries).toBe(0);
    expect(result.previousNodeCalls).toBeLessThanOrEqual(12);
  });

  it('stops at the budget and runs the exhaustive query once when nothing matched', async () => {
    const result = await work(paragraphs(3) + spans(6_000), { budget: 100 });
    expect(result.exhaustiveQueries).toBe(1);
    expect(result.previousNodeCalls).toBeLessThanOrEqual(100);
  });

  it('fits a long syntax-highlighted block at the end inside the default budget without the exhaustive query', async () => {
    // Walking backwards meets the 3000 <span>s before the <code>/<pre> that owns them: the default budget must cover them.
    const result = await work(`${paragraphs(20)}<pre><code>${spans(3000)}</code></pre>`);
    expect(result.exhaustiveQueries).toBe(0);
  });

  it('never inspects more than 4000 nodes with the default budget, however long the text-free tail is', async () => {
    const result = await work(paragraphs(3) + spans(10_000));
    expect(result.exhaustiveQueries).toBe(1);
    expect(result.previousNodeCalls).toBeLessThanOrEqual(4_000);
  });
});
