import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';

/**
 * Real-browser regression for the diagnostics watchdog (single poller, adaptive cadence, write throttling).
 * The page runs on a synthetic clock (Date.now / setTimeout / setInterval are replaced before the bundle loads), so
 * minutes of watchdog time execute in milliseconds and every assertion is deterministic.
 */

const CLOCK_HARNESS = `
(() => {
  let now = 1000000;
  let nextId = 1;
  let hidden = false;
  const timers = new Map();
  const errors = [];
  const counts = { local: 0, session: 0, chromeSet: 0, intervalsCreated: 0 };

  Date.now = () => now;
  window.setTimeout = (fn, delay) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(0, Number(delay) || 0), fn, every: 0 });
    return id;
  };
  window.clearTimeout = id => { timers.delete(id); };
  window.setInterval = (fn, delay) => {
    counts.intervalsCreated++;
    const id = nextId++;
    const every = Math.max(1, Number(delay) || 1);
    timers.set(id, { at: now + every, fn, every });
    return id;
  };
  window.clearInterval = id => { timers.delete(id); };

  const originalSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (this === window.localStorage) counts.local++;
    else if (this === window.sessionStorage) counts.session++;
    return originalSetItem.call(this, key, value);
  };
  window.chrome = {
    storage: {
      local: {
        get(_keys, cb) { cb({}); },
        set() { counts.chromeSet++; },
      },
    },
  };

  const defineVisibility = () => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  };
  defineVisibility();

  window.__clock = {
    now: () => now,
    pending: () => timers.size,
    counts,
    errors,
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let pickedId = null;
        let pickedAt = Infinity;
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < pickedAt) { pickedAt = timer.at; pickedId = id; }
        }
        if (pickedId === null) break;
        const timer = timers.get(pickedId);
        now = Math.max(now, timer.at);
        if (timer.every) timer.at = now + timer.every; else timers.delete(pickedId);
        try { timer.fn(); } catch (error) { errors.push(String(error)); }
      }
      now = target;
    },
    setHidden(value) {
      hidden = Boolean(value);
      document.dispatchEvent(new Event('visibilitychange'));
    },
  };
})();
`;

const FIXTURE =
  '<main id="chat"><div data-message-author-role="assistant"><p>hello</p></div></main>' +
  '<form onsubmit="return false"><textarea id="prompt-textarea"></textarea>' +
  '<button type="button" data-testid="send-button" id="send">Send</button></form>';

const FIRST_TICK_MS = 1_600;
const VISIBLE_MS = 4_500;
const HIDDEN_MS = 30_000;

let browser: Browser;
let page: Page;
let server: ReturnType<typeof Bun.serve>;
let temporary: string;
let bundle: string;
let url: string;
let pageErrors: string[] = [];

/** Timers the bundle itself leaves pending at import time. Assertions use the delta against this baseline. */
let baselinePending = 0;

const clock = {
  advance: (ms: number) => page.evaluate(m => (window as any).__clock.advance(m), ms),
  pending: () => page.evaluate(() => (window as any).__clock.pending() as number),
  setHidden: (hidden: boolean) => page.evaluate(h => (window as any).__clock.setHidden(h), hidden),
  counts: () =>
    page.evaluate(() => ({ ...(window as any).__clock.counts }) as {
      local: number;
      session: number;
      chromeSet: number;
      intervalsCreated: number;
    }),
  errors: () => page.evaluate(() => [...(window as any).__clock.errors] as string[]),
};

/** Starts the watchdog and records every published report time (synthetic clock) in window.__published. */
const startAndRecord = () =>
  page.evaluate(() => {
    const w = window as any;
    w.__published = [] as number[];
    w.__reports = [] as any[];
    w.__bsd.subscribeBridgeHealth((report: any) => {
      w.__published.push(w.__clock.now());
      w.__reports.push(report);
    });
    w.__bsd.startProactiveBridgeWatchdog();
  });

const published = () => page.evaluate(() => ((window as any).__published as number[]).length);
const lastReport = () => page.evaluate(() => ((window as any).__reports as any[]).at(-1) ?? null);

beforeAll(async () => {
  const chrome = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(candidate => candidate && existsSync(candidate));
  if (!chrome) throw new Error('Chrome executable unavailable for the diagnostics watchdog browser test.');
  temporary = mkdtempSync(join(tmpdir(), 'openmcp-diag-watchdog-'));
  const entry = join(temporary, 'entry.ts');
  const source = fileURLToPath(new URL('./bridgeSelfDiagnostics.ts', import.meta.url));
  writeFileSync(entry, `import * as bsd from ${JSON.stringify(source)}; (window as any).__bsd = bsd;`);
  // ESM on purpose: the shared Logger probes `import.meta.env`, which is a SyntaxError inside a classic/IIFE script.
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' });
  if (!built.success) throw new Error(built.logs.map(log => log.message).join('\n'));
  bundle = await built.outputs[0]!.text();
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(FIXTURE, { headers: { 'content-type': 'text/html' } }),
  });
  url = `http://127.0.0.1:${server.port}/c/test`;
  browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check'],
  });
  page = await browser.newPage();
  page.on('pageerror', error => pageErrors.push(String(error)));
}, 30000);

/** Loads a fresh document with the synthetic clock and the bundle. `keepStorage` simulates a reload of the same conversation. */
async function loadPage(keepStorage = false): Promise<void> {
  await page.goto(url);
  if (!keepStorage) await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.addScriptTag({ content: CLOCK_HARNESS });
  await page.addScriptTag({ content: bundle, type: 'module' });
  await page.waitForFunction(() => (window as any).__bsd !== undefined, { timeout: 5000 });
  baselinePending = await clock.pending();
}

beforeEach(async () => {
  pageErrors = [];
  await loadPage();
});

afterEach(async () => {
  // Stop first so a leftover timer never leaks into the next document, then assert nothing blew up on the page.
  await page.evaluate(() => (window as any).__bsd?.stopProactiveBridgeWatchdog?.());
  expect(await clock.errors()).toEqual([]);
  expect(pageErrors).toEqual([]);
});

afterAll(async () => {
  await browser?.close();
  await server?.stop(true);
  if (temporary) rmSync(temporary, { recursive: true, force: true });
});

describe('diagnostics watchdog: single poller', () => {
  it('arms exactly one timer, publishes nothing before the first tick and nothing is left on setInterval', async () => {
    const intervalsBefore = (await clock.counts()).intervalsCreated;
    await startAndRecord();
    expect((await clock.pending()) - baselinePending).toBe(1);
    expect((await clock.counts()).intervalsCreated).toBe(intervalsBefore);

    await clock.advance(FIRST_TICK_MS - 1);
    expect(await published()).toBe(0);
    expect(await page.evaluate(() => (window as any).__bsd.getLatestBridgeHealth())).toBeNull();

    await clock.advance(1);
    expect(await published()).toBe(1);
    expect(await page.evaluate(() => (window as any).__bsd.getLatestBridgeHealth() !== null)).toBe(true);
  });

  it('keeps one pending timer and a 4.5s cadence over many ticks while visible', async () => {
    await startAndRecord();
    await clock.advance(FIRST_TICK_MS + VISIBLE_MS * 10);
    expect(await published()).toBe(11);
    expect((await clock.pending()) - baselinePending).toBe(1);
    const times = await page.evaluate(() => (window as any).__published as number[]);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBe(VISIBLE_MS);
  });

  it('is idempotent: starting twice does not create a second poller', async () => {
    await startAndRecord();
    await page.evaluate(() => (window as any).__bsd.startProactiveBridgeWatchdog());
    expect((await clock.pending()) - baselinePending).toBe(1);
    await clock.advance(FIRST_TICK_MS + VISIBLE_MS * 2);
    expect(await published()).toBe(3);
  });

  it('stops cleanly, ignores visibility changes while stopped, and can be restarted', async () => {
    await startAndRecord();
    await clock.advance(FIRST_TICK_MS);
    expect(await published()).toBe(1);

    await page.evaluate(() => (window as any).__bsd.stopProactiveBridgeWatchdog());
    expect((await clock.pending()) - baselinePending).toBe(0);
    await clock.setHidden(true);
    await clock.setHidden(false);
    await clock.advance(120_000);
    expect(await published()).toBe(1);
    expect((await clock.pending()) - baselinePending).toBe(0);

    await page.evaluate(() => (window as any).__bsd.startProactiveBridgeWatchdog());
    expect((await clock.pending()) - baselinePending).toBe(1);
    await clock.advance(FIRST_TICK_MS);
    expect(await published()).toBe(2);
  });
});

describe('diagnostics watchdog: hidden tab', () => {
  it('drops to a 30s heartbeat instead of stopping, and refreshes at once when the tab is visible again', async () => {
    await startAndRecord();
    await clock.advance(FIRST_TICK_MS);
    expect(await published()).toBe(1);

    await clock.setHidden(true);
    expect((await clock.pending()) - baselinePending).toBe(1);
    await clock.advance(HIDDEN_MS - 1);
    expect(await published()).toBe(1); // nothing at the old 4.5s cadence
    await clock.advance(1);
    expect(await published()).toBe(2); // heartbeat: the auto-heal safety net is still alive in background tabs
    await clock.advance(HIDDEN_MS);
    expect(await published()).toBe(3);
    expect((await clock.pending()) - baselinePending).toBe(1);

    // Some hidden time passes (still inside the heartbeat gap), so the cached report is stale when the tab comes back.
    await clock.advance(10_000);
    expect(await published()).toBe(3);
    await clock.setHidden(false);
    await clock.advance(0);
    expect(await published()).toBe(4); // immediate tick on return
    await clock.advance(VISIBLE_MS - 1);
    expect(await published()).toBe(4);
    await clock.advance(1);
    expect(await published()).toBe(5); // back on the 4.5s cadence
    expect((await clock.pending()) - baselinePending).toBe(1);
  });

  it('reports the background tab as throttled while hidden', async () => {
    await startAndRecord();
    await clock.setHidden(true);
    await clock.advance(HIDDEN_MS);
    const report = await lastReport();
    expect(report.issues.map((issue: { code: string }) => issue.code)).toContain('tab_background_throttled');
  });
});

describe('diagnostics watchdog: connection state published by the sidebar', () => {
  it('invalidates the cached report and publishes right away when the state changes, and ignores repeats', async () => {
    await startAndRecord();
    await clock.advance(FIRST_TICK_MS);
    const baseCount = await published();

    await page.evaluate(() =>
      (window as any).__bsd.setBridgeConnectionState({ isConnected: false, connectionStatus: 'disconnected' }),
    );
    expect((await clock.pending()) - baselinePending).toBe(1); // re-armed, not duplicated
    await clock.advance(0);
    expect(await published()).toBe(baseCount + 1);
    let report = await lastReport();
    expect(report.network.mcpConnected).toBe(false);
    expect(report.network.connectionStatus).toBe('disconnected');
    expect(report.issues.map((issue: { code: string }) => issue.code)).toContain('mcp_disconnected');

    // Same state again: no new timer, no new report.
    await page.evaluate(() =>
      (window as any).__bsd.setBridgeConnectionState({ isConnected: false, connectionStatus: 'disconnected' }),
    );
    await clock.advance(0);
    expect(await published()).toBe(baseCount + 1);

    await page.evaluate(() =>
      (window as any).__bsd.setBridgeConnectionState({ isConnected: true, connectionStatus: 'connected' }),
    );
    await clock.advance(0);
    report = await lastReport();
    expect(report.network.mcpConnected).toBe(true);
    expect(report.issues.map((issue: { code: string }) => issue.code)).not.toContain('mcp_disconnected');
  });

  it('lets CDP callers without arguments see the published state, and null restores the global fallback', async () => {
    await page.evaluate(() =>
      (window as any).__bsd.setBridgeConnectionState({ isConnected: false, connectionStatus: 'disconnected' }),
    );
    const published = await page.evaluate(() => (window as any).__bsd.inspectBridgeHealth().network);
    expect(published).toEqual({ online: true, mcpConnected: false, connectionStatus: 'disconnected' });

    await page.evaluate(() => (window as any).__bsd.setBridgeConnectionState(null));
    const fallback = await page.evaluate(() => (window as any).__bsd.inspectBridgeHealth().network);
    expect(fallback.mcpConnected).toBe(true);
    expect(fallback.connectionStatus).toBe('unknown');
  });
});

describe('diagnostics: report cache', () => {
  it('shares one report inside the TTL, recomputes after it, and force bypasses it', async () => {
    const result = await page.evaluate(() => {
      const w = window as any;
      const first = w.__bsd.inspectBridgeHealth();
      const second = w.__bsd.inspectBridgeHealth();
      const forced = w.__bsd.inspectBridgeHealth(undefined, { force: true });
      w.__clock.advance(901);
      const afterTtl = w.__bsd.inspectBridgeHealth();
      const viaCdp = w.__openmcpBridgeDiagnostics;
      w.__bsd.startProactiveBridgeWatchdog();
      const cdp = w.__openmcpBridgeDiagnostics.inspect();
      const cdpForced = w.__openmcpBridgeDiagnostics.inspect({ force: true });
      return {
        sharedInsideTtl: first === second,
        forceBypasses: forced !== second,
        recomputedAfterTtl: afterTtl !== forced,
        cdpNoArgsSameShape: typeof cdp.overallStatus === 'string',
        cdpForceBypasses: cdpForced !== cdp,
        cdpWasUndefinedBeforeStart: viaCdp === undefined,
      };
    });
    expect(result).toEqual({
      sharedInsideTtl: true,
      forceBypasses: true,
      recomputedAfterTtl: true,
      cdpNoArgsSameShape: true,
      cdpForceBypasses: true,
      cdpWasUndefinedBeforeStart: true,
    });
  });

  it('never hands a cached report to a call that asks about a different connection state', async () => {
    const result = await page.evaluate(() => {
      const w = window as any;
      const connected = { isConnected: true, connectionStatus: 'connected' };
      const disconnected = { isConnected: false, connectionStatus: 'disconnected' };
      // All three calls land in the same synthetic millisecond, well inside the 900ms TTL.
      const first = w.__bsd.inspectBridgeHealth(connected);
      const second = w.__bsd.inspectBridgeHealth(disconnected);
      const third = w.__bsd.inspectBridgeHealth(connected);
      return {
        first: first.network.mcpConnected,
        second: second.network.mcpConnected,
        third: third.network.mcpConnected,
        secondIsAFreshReport: second !== first,
      };
    });
    expect(result).toEqual({ first: true, second: false, third: true, secondIsAFreshReport: true });
  });

  it('lets an explicit connection state win over the published one without leaking into later calls', async () => {
    const result = await page.evaluate(() => {
      const w = window as any;
      w.__bsd.setBridgeConnectionState({ isConnected: false, connectionStatus: 'disconnected' });
      const explicit = w.__bsd.inspectBridgeHealth({ isConnected: true, connectionStatus: 'connected' }).network;
      const publishedAgain = w.__bsd.inspectBridgeHealth().network;
      return { explicit, publishedAgain };
    });
    expect(result.explicit).toEqual({ online: true, mcpConnected: true, connectionStatus: 'connected' });
    expect(result.publishedAgain).toEqual({ online: true, mcpConnected: false, connectionStatus: 'disconnected' });
  });
});

describe('diagnostics: conversation text sampling', () => {
  const fillConversation = (paragraphs: number) =>
    page.evaluate(count => {
      document.querySelector('main')!.insertAdjacentHTML('beforeend', '<p>paragraph</p>'.repeat(count));
    }, paragraphs);
  const idleMs = () =>
    page.evaluate(
      () =>
        (window as any).__bsd.inspectBridgeHealth(undefined, { force: true }).generationAndSubmit
          .msSinceLastDomTextChange as number,
    );
  // fromEnd = 1 is the newest <p> of <main>. Every edit writes a different text so it is a real change.
  const editParagraphFromEnd = (fromEnd: number) =>
    page.evaluate(k => {
      const w = window as any;
      w.__edits = (w.__edits ?? 0) + 1;
      const all = document.querySelectorAll('main p');
      all[all.length - k]!.textContent = `edited ${k} #${w.__edits}`;
    }, fromEnd);

  it('notices a text change inside the newest 12 text elements and ignores older ones', async () => {
    await fillConversation(300);
    expect(await idleMs()).toBe(0); // first sample: the tail signature goes from empty to something
    await clock.advance(5_000);
    expect(await idleMs()).toBe(5_000); // nothing changed

    await editParagraphFromEnd(1);
    expect(await idleMs()).toBe(0); // the newest element
    await clock.advance(5_000);
    await editParagraphFromEnd(12);
    expect(await idleMs()).toBe(0); // the oldest element still inside the window
    await clock.advance(5_000);
    await editParagraphFromEnd(13);
    expect(await idleMs()).toBe(5_000); // one past the window: not activity
    await editParagraphFromEnd(300);
    expect(await idleMs()).toBe(5_000); // the start of the conversation: not activity
  });

  it('samples a very large conversation without running the exhaustive text-element query', async () => {
    await fillConversation(20_000);
    const exhaustiveQueries = await page.evaluate(() => {
      let calls = 0;
      const original = Element.prototype.querySelectorAll;
      Element.prototype.querySelectorAll = function (this: Element, selector: string) {
        if (selector === 'pre, code, p, li') calls++;
        return original.call(this, selector);
      } as typeof Element.prototype.querySelectorAll;
      try {
        (window as any).__bsd.inspectBridgeHealth(undefined, { force: true });
      } finally {
        Element.prototype.querySelectorAll = original;
      }
      return calls;
    });
    expect(exhaustiveQueries).toBe(0);
  });

  it('notices text appended to a long element, which is how a streamed answer grows', async () => {
    // The first 160 characters stay identical while the answer streams, so the signature must come from the END of each element.
    await page.evaluate(() => {
      document.querySelector('main')!.insertAdjacentHTML('beforeend', `<p id="stream">${'x'.repeat(400)}</p>`);
    });
    expect(await idleMs()).toBe(0);
    await clock.advance(5_000);
    expect(await idleMs()).toBe(5_000);
    await page.evaluate(() => {
      document.getElementById('stream')!.textContent += ' and a few more words';
    });
    expect(await idleMs()).toBe(0);
  });

  it('sees a change anywhere in the last 160 characters of an element, and none before them', async () => {
    const setChar = (index: number, char: string) =>
      page.evaluate(
        (i, c) => {
          const element = document.getElementById('long')!;
          const text = element.textContent!;
          element.textContent = text.slice(0, i) + c + text.slice(i + 1);
        },
        index,
        char,
      );
    await page.evaluate(() => {
      document.querySelector('main')!.insertAdjacentHTML('beforeend', `<p id="long">${'a'.repeat(300)}</p>`);
    });
    expect(await idleMs()).toBe(0);
    await clock.advance(5_000);
    await setChar(200, 'B'); // 100 characters from the end: far from the last words, still inside the window
    expect(await idleMs()).toBe(0);
    await clock.advance(5_000);
    await setChar(50, 'C'); // 250 characters from the end: older than the window
    expect(await idleMs()).toBe(5_000);
  });

  it('ignores text changes outside <main>: the page chrome is not the conversation', async () => {
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<p id="outside">status 0</p>');
    });
    expect(await idleMs()).toBe(0);
    await clock.advance(5_000);
    await page.evaluate(() => {
      document.getElementById('outside')!.textContent = 'status 1';
    });
    expect(await idleMs()).toBe(5_000);
  });

  it('does not walk the DOM again when another connection state forces a recompute inside the sample interval', async () => {
    const walks = await page.evaluate(() => {
      const w = window as any;
      let calls = 0;
      const original = Document.prototype.createTreeWalker;
      Document.prototype.createTreeWalker = function (this: Document, ...args: any[]) {
        calls++;
        return (original as any).apply(this, args);
      } as typeof Document.prototype.createTreeWalker;
      try {
        w.__bsd.inspectBridgeHealth({ isConnected: true, connectionStatus: 'connected' });
        // Another state is a report cache miss, yet the conversation text was sampled a synthetic instant ago.
        w.__bsd.inspectBridgeHealth({ isConnected: false, connectionStatus: 'disconnected' });
      } finally {
        Document.prototype.createTreeWalker = original;
      }
      return calls;
    });
    expect(walks).toBe(1);
  });

  describe('a card that was never executed', () => {
    const stuckCardFlagged = () =>
      page.evaluate(() =>
        (window as any).__bsd
          .inspectBridgeHealth(undefined, { force: true })
          .issues.some((issue: { code: string }) => issue.code === 'unrendered_function_call'),
      ) as Promise<boolean>;
    // The boot baseline is captured by the first sample after 1.5s; the card is added only after that, so it is not part of it.
    const addCardAfterBoot = async () => {
      await clock.advance(2_000);
      await idleMs();
      await page.evaluate(() => {
        (window as any).__mcpAutomationState = { autoExecute: true };
        document
          .querySelector('main')!
          .insertAdjacentHTML('beforeend', '<div class="function-block"><button class="execute-button">Run</button></div>');
      });
    };

    it('is flagged once the conversation has been seen changing after boot and the card sat unexecuted', async () => {
      await addCardAfterBoot();
      await editParagraphFromEnd(1); // live text after boot
      await idleMs(); // sample it
      await clock.advance(3_000);
      expect(await stuckCardFlagged()).toBe(true);
    });

    it('is not flagged when the text never changed after boot (a restored page, not a live conversation)', async () => {
      await addCardAfterBoot();
      await clock.advance(3_000);
      expect(await stuckCardFlagged()).toBe(false);
    });
  });
});

describe('diagnostics watchdog: subscription channel', () => {
  it('replays the latest report on request, stops after unsubscribe, and survives a throwing panel', async () => {
    await startAndRecord();
    await clock.advance(FIRST_TICK_MS);
    const result = await page.evaluate(() => {
      const w = window as any;
      const replayed: any[] = [];
      const unsubscribe = w.__bsd.subscribeBridgeHealth((report: any) => replayed.push(report), { replay: true });
      const replayedOnSubscribe = replayed.length;
      w.__bsd.subscribeBridgeHealth(() => {
        throw new Error('broken panel');
      });
      w.__clock.advance(4500);
      const afterTick = replayed.length;
      unsubscribe();
      w.__clock.advance(4500);
      return { replayedOnSubscribe, afterTick, afterUnsubscribe: replayed.length, errors: w.__clock.errors.length };
    });
    expect(result).toEqual({ replayedOnSubscribe: 1, afterTick: 2, afterUnsubscribe: 2, errors: 0 });
  });
});

describe('diagnostics watchdog: storage write throttling', () => {
  it('does not write to storage on every tick (regression guard for the old per-tick writes)', async () => {
    await startAndRecord();
    const ticks = 14;
    await clock.advance(FIRST_TICK_MS + VISIBLE_MS * (ticks - 1)); // ~60s of watchdog time
    expect(await published()).toBe(ticks);
    const counts = await clock.counts();
    // Before: every tick wrote a probe key + the conversation snapshot to localStorage (>= 2 x ticks) and synced chrome.storage.
    // Now, over ~60s: 1 probe (60s TTL) + 3 snapshot refreshes (20s) = 4 local, 3 session, and 2 chrome.storage syncs (30s). One of slack each.
    expect(counts.local).toBeLessThanOrEqual(5);
    expect(counts.session).toBeLessThanOrEqual(4);
    expect(counts.chromeSet).toBeLessThanOrEqual(3);
    // ...but the first state is still recorded.
    expect(counts.session).toBeGreaterThanOrEqual(1);
    expect(counts.chromeSet).toBeGreaterThanOrEqual(1);
  });

  it('flushes the throttled snapshot on pagehide so the reload contrast keeps the latest state', async () => {
    await startAndRecord();
    await clock.advance(FIRST_TICK_MS); // first snapshot is written
    const readStop = () =>
      page.evaluate(() => {
        const key = Object.keys(sessionStorage).find(k => k.startsWith('openmcp_conv_selfdiag_v1:'));
        return key ? (JSON.parse(sessionStorage.getItem(key)!).stopButtonVisible as boolean) : null;
      });
    expect(await readStop()).toBe(false);

    await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', '<button type="button" aria-label="Stop generating">Stop</button>');
    });
    await clock.advance(VISIBLE_MS); // changed state, but inside the 5s debounce gap: held back
    expect(await readStop()).toBe(false);

    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    expect(await readStop()).toBe(true);
  });

  it('grows the persisted reload count across reloads (it used to stay at 1)', async () => {
    const bootAndRead = async () => {
      await startAndRecord();
      await clock.advance(FIRST_TICK_MS);
      return page.evaluate(() => {
        const key = Object.keys(sessionStorage).find(k => k.startsWith('openmcp_conv_selfdiag_v1:'));
        return key ? (JSON.parse(sessionStorage.getItem(key)!).reloadCount as number) : null;
      });
    };
    expect(await bootAndRead()).toBe(0);
    await page.evaluate(() => (window as any).__bsd.stopProactiveBridgeWatchdog());

    await loadPage(true);
    expect(await bootAndRead()).toBe(1);
    await page.evaluate(() => (window as any).__bsd.stopProactiveBridgeWatchdog());

    await loadPage(true);
    expect(await bootAndRead()).toBe(2);
  });
});

describe('proactive heal: backoff, circuit breaker and escalation wired into the watchdog', () => {
  type GovernorView = {
    contextKey: string;
    symptoms: {
      symptom: string;
      attempts: number;
      escalations: number;
      circuit: 'closed' | 'open' | 'half_open';
      nextAttemptAt: number;
    }[];
  };
  const governor = () =>
    page.evaluate(() => (window as any).__openmcpBridgeDiagnostics.governor()) as Promise<GovernorView>;
  const attemptsOf = async () => (await governor()).symptoms[0]?.attempts ?? 0;
  // The effects only the intrusive steps have: 4 (remount: `resize`), 5 (`mcp:force-reconnect`) and 6 (the subsystems' heal).
  const watchIntrusiveEffects = () =>
    page.evaluate(() => {
      const w = window as any;
      w.__intrusive = { resize: 0, reconnect: 0, delegated: 0 };
      window.addEventListener('resize', () => w.__intrusive.resize++);
      document.addEventListener('mcp:force-reconnect', () => w.__intrusive.reconnect++);
      w.__openmcpNetworkDiagnostics = {
        heal: () => {
          w.__intrusive.delegated++;
        },
      };
    });
  const intrusiveEffects = () =>
    page.evaluate(() => ({ ...(window as any).__intrusive })) as Promise<{
      resize: number;
      reconnect: number;
      delegated: number;
    }>;
  const effectsOf = (count: number) => ({ resize: count, reconnect: count, delegated: count });
  const pausedNotices = () =>
    page.evaluate(
      () =>
        (((window as any).__mcpSidebarLogStore?.entries ?? []) as { event: string; summary: string }[]).filter(
          entry => entry.event === 'BRIDGE_SELF_HEAL' && entry.summary.includes('en pausa'),
        ).length,
    );
  // Whole visible ticks, so each one sees the page like a real tick, and the microtasks of a heal settle in between.
  const runFor = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += VISIBLE_MS) await clock.advance(VISIBLE_MS);
  };
  // Stops on the tick whose run reached `attempts`, before the next one can happen.
  const runUntilAttempts = async (attempts: number) => {
    for (let elapsed = 0; elapsed < 900_000 && (await attemptsOf()) < attempts; elapsed += VISIBLE_MS) {
      await clock.advance(VISIBLE_MS);
    }
    expect(await attemptsOf()).toBe(attempts);
  };
  // A card nobody executes on a live conversation, with the MCP link down: a symptom the heal cannot fix (nothing here
  // handles the click) and one where every intrusive step has something to do.
  const stickCard = async () => {
    await startAndRecord();
    await watchIntrusiveEffects();
    await clock.advance(FIRST_TICK_MS + 500); // the first tick takes the boot baseline
    await page.evaluate(() => {
      // Published only now: a new connection state re-arms the watchdog at once, so the baseline tick would come
      // after the card, and a card already in the DOM at the baseline does not count as stuck.
      (window as any).__bsd.setBridgeConnectionState({ isConnected: false, connectionStatus: 'disconnected' });
      (window as any).__mcpAutomationState = { autoExecute: true };
      document
        .querySelector('main')!
        .insertAdjacentHTML('beforeend', '<div class="function-block"><button class="execute-button">Run</button></div>');
      document.querySelector('main p')!.textContent = 'live text after boot';
    });
  };

  it('runs light first, escalates a bounded number of times, then opens the circuit and says so once', async () => {
    await stickCard();
    await runUntilAttempts(3);
    expect(await intrusiveEffects()).toEqual(effectsOf(0)); // three light runs: nothing the person can feel yet
    await runUntilAttempts(4);
    expect(await intrusiveEffects()).toEqual(effectsOf(1)); // the first escalation
    await runUntilAttempts(5);
    expect(await intrusiveEffects()).toEqual(effectsOf(1)); // light again, after a longer wait
    await runUntilAttempts(6);
    expect((await governor()).symptoms).toMatchObject([
      { symptom: 'missed_auto_exec_card', attempts: 6, escalations: 2, circuit: 'open' },
    ]);
    expect(await pausedNotices()).toBe(0); // the circuit is reported on the next look, not on the run that exhausted it
    await runFor(VISIBLE_MS);
    expect(await pausedNotices()).toBe(1);
  });

  it('stays quiet for half an hour: a handful of runs instead of one every nine seconds', async () => {
    await stickCard();
    await runFor(1_800_000);
    const [symptom] = (await governor()).symptoms;
    // Six runs to open the circuit, then one probe per ten minutes. The old fixed 6s limit ran about 200 heals in that time.
    expect(symptom!.attempts).toBeGreaterThanOrEqual(6);
    expect(symptom!.attempts).toBeLessThanOrEqual(8);
    expect(symptom!.circuit).toBe('open');
    const effects = await intrusiveEffects();
    expect(effects.resize).toBeLessThanOrEqual(4); // the escalation cap
    expect(effects).toEqual(effectsOf(effects.resize)); // the three intrusive steps always go together
    expect(await pausedNotices()).toBe(1); // the probes never repeat the notice
  });

  it('starts over in another conversation', async () => {
    await stickCard();
    await runUntilAttempts(6);
    await runFor(VISIBLE_MS);
    expect((await governor()).symptoms[0]!.circuit).toBe('open');

    await page.evaluate(() => history.pushState({}, '', '/c/other'));
    await runFor(VISIBLE_MS);
    const view = await governor();
    expect(view.contextKey).toBe('/c/other');
    expect(view.symptoms).toMatchObject([
      { symptom: 'missed_auto_exec_card', attempts: 1, escalations: 0, circuit: 'closed' },
    ]);
  });

  it('ends the episode once the symptom is gone, so the next one starts fresh', async () => {
    await stickCard();
    await runUntilAttempts(3);
    await page.evaluate(() => document.querySelector('.function-block')!.remove());
    await runFor(3 * VISIBLE_MS); // absent for longer than the recovery window
    expect((await governor()).symptoms).toEqual([]);
    await page.evaluate(() => {
      document
        .querySelector('main')!
        .insertAdjacentHTML('beforeend', '<div class="function-block"><button class="execute-button">Run</button></div>');
      document.querySelector('main p')!.textContent = 'live text again';
    });
    await runUntilAttempts(1);
  });

  it('leaves a heal that a person asked for alone: every step runs and the governor is not consulted', async () => {
    await stickCard();
    await runUntilAttempts(6);
    await runFor(VISIBLE_MS); // circuit open: the watchdog itself stays away now
    const effectsBefore = await intrusiveEffects();
    const [before] = (await governor()).symptoms;
    await page.evaluate(() => {
      (window as any).__manual = (window as any).__openmcpBridgeDiagnostics.heal({});
    });
    await clock.advance(1_000); // a heal may wait on the synthetic clock
    await page.evaluate(async () => {
      await (window as any).__manual;
      return true;
    });
    expect(await intrusiveEffects()).toEqual({
      resize: effectsBefore.resize + 1,
      reconnect: effectsBefore.reconnect + 1,
      delegated: effectsBefore.delegated + 1,
    });
    const [after] = (await governor()).symptoms;
    expect([after!.attempts, after!.escalations, after!.circuit]).toEqual([
      before!.attempts,
      before!.escalations,
      before!.circuit,
    ]);
  });
});
