import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';

// El diagnóstico profundo de red (window.__openmcpNetworkDiagnostics) debe verse igual en el componente
// «network_mcp», en la insignia global y en el resumen. Si no, la tarjeta diría «sano» junto a una red en rojo.

const FIXTURE = '<!doctype html><html><body><main><p>conversation</p></main></body></html>';

let browser: Browser;
let page: Page;
let server: ReturnType<typeof Bun.serve>;
let bundle = '';
let temporary = '';

beforeAll(async () => {
  const chrome = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(candidate => candidate && existsSync(candidate));
  if (!chrome) throw new Error('Chrome executable unavailable for the network diagnostics browser test.');
  temporary = mkdtempSync(join(tmpdir(), 'openmcp-diag-network-'));
  const entry = join(temporary, 'entry.ts');
  const source = fileURLToPath(new URL('./bridgeSelfDiagnostics.ts', import.meta.url));
  writeFileSync(entry, `import * as bsd from ${JSON.stringify(source)}; (window as any).__bsd = bsd;`);
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' });
  if (!built.success) throw new Error(built.logs.map(log => log.message).join('\n'));
  bundle = await built.outputs[0]!.text();
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(FIXTURE, { headers: { 'content-type': 'text/html' } }),
  });
  browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check'],
  });
  page = await browser.newPage();
}, 30000);

beforeEach(async () => {
  await page.goto(`http://127.0.0.1:${server.port}/c/test`);
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.addScriptTag({ content: bundle, type: 'module' });
  await page.waitForFunction(() => (window as any).__bsd !== undefined, { timeout: 5000 });
});

afterAll(async () => {
  await page.evaluate(() => (window as any).__bsd?.stopProactiveBridgeWatchdog?.()).catch(() => {});
  await browser?.close();
  await server?.stop(true);
  if (temporary) rmSync(temporary, { recursive: true, force: true });
});

type Report = {
  overallStatus: 'ok' | 'warning' | 'error';
  summaryText: string;
  issues: { code: string }[];
  components: { id: string; status: string; details: string[] }[];
};

const inspectWith = (network: unknown) =>
  page.evaluate(sub => {
    const w = window as any;
    if (sub === 'throws') {
      w.__openmcpNetworkDiagnostics = {
        inspect: () => {
          throw new Error('boom');
        },
      };
    } else if (sub) {
      w.__openmcpNetworkDiagnostics = { inspect: () => sub };
    } else {
      delete w.__openmcpNetworkDiagnostics;
    }
    return w.__bsd.inspectBridgeHealth(undefined, { force: true });
  }, network as any) as Promise<Report>;

const component = (report: Report) => report.components.find(item => item.id === 'network_mcp')!;

describe('autodiagnóstico: la red profunda llega a la insignia global y al resumen', () => {
  it('un fallo crítico de red deja el estado global en error y lo dice en el resumen', async () => {
    const report = await inspectWith({ status: 'critical', summary: 'El Service Worker no responde' });

    expect(component(report).status).toBe('error');
    expect(report.overallStatus).toBe('error');
    expect(report.summaryText).toContain('Red: El Service Worker no responde');
  });

  it('un aviso de red nunca deja el estado global por debajo de aviso y se nombra en el resumen', async () => {
    const report = await inspectWith({ status: 'warning', summary: 'Latencia alta con el Service Worker' });

    expect(['warning', 'error']).toContain(report.overallStatus);
    expect(report.summaryText).toContain('Red: Latencia alta con el Service Worker');
  });

  it('un aviso sin texto usa una frase de respaldo en vez de dejar el resumen vacío', async () => {
    const report = await inspectWith({ status: 'warning' });

    expect(report.summaryText).toContain('Red: el diagnóstico profundo de red detectó una degradación.');
  });

  it('red sana: el resumen no menciona la red y el estado global no cambia', async () => {
    const without = await inspectWith(null);
    const healthy = await inspectWith({ status: 'ok', summary: 'Todo estable' });

    expect(healthy.summaryText).not.toContain('Red:');
    expect(healthy.overallStatus).toBe(without.overallStatus);
    expect(healthy.summaryText).toBe(without.summaryText);
  });

  it('la lista de incidencias (la que dispara reparaciones) no cambia por culpa de la red', async () => {
    const without = await inspectWith(null);
    const critical = await inspectWith({ status: 'critical', summary: 'caída' });

    expect(critical.issues.map(issue => issue.code)).toEqual(without.issues.map(issue => issue.code));
  });

  it('si el diagnóstico de red lanza una excepción, el informe sale igual y sin mención de red', async () => {
    const without = await inspectWith(null);
    const broken = await inspectWith('throws');

    expect(broken.overallStatus).toBe(without.overallStatus);
    expect(broken.summaryText).not.toContain('Red:');
  });

  it('una respuesta asíncrona (promesa) se ignora: no se puede leer a tiempo', async () => {
    const without = await inspectWith(null);
    const report = await page.evaluate(() => {
      const w = window as any;
      w.__openmcpNetworkDiagnostics = { inspect: () => Promise.resolve({ status: 'critical', summary: 'tarde' }) };
      return w.__bsd.inspectBridgeHealth(undefined, { force: true });
    }) as Report;

    expect(report.overallStatus).toBe(without.overallStatus);
    expect(report.summaryText).not.toContain('Red:');
  });
});
