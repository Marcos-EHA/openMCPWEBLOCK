import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'fs';
import { dirname, resolve, join } from 'path';
import { tmpdir } from 'os';
import {
  getBridgeDiagnosticsMCPTools,
  recordBridgeCriticalFailureOrRecovery,
} from './BridgeDiagnosticsMCPTools.js';
import { readProjectCanvasRegister } from '../collaboration/ProjectCanvasStore.js';
import {
  inspectActiveAdapterContract,
  healActiveAdapterContract,
  scanHeuristicDomCandidates,
  registerGlobalAdapterContractDiagnostics,
  buildSafeStructuralDescriptor,
  getAdapterContractHistory,
} from '../../../chrome-extension/source/pages/content/src/services/bridgeAdapterContractDiagnostics.js';

const HISTORY_PATH = resolve(process.cwd(), '.openmcp', 'bridge-diagnostics-history.json');
const CANVAS_PATH = resolve(process.cwd(), '.openmcp', 'lienzo', 'register.json');

let originalHistoryContent: string | null = null;
let originalCanvasContent: string | null = null;
let originalLocalAppData: string | undefined;
let isolatedLocalAppDataDir: string | null = null;

function writeEmptyHistory(): void {
  mkdirSync(dirname(HISTORY_PATH), { recursive: true });
  writeFileSync(
    HISTORY_PATH,
    JSON.stringify({ launchHistory: [], failureCounters: {} }, null, 2),
    'utf8',
  );
}

beforeAll(() => {
  originalHistoryContent = existsSync(HISTORY_PATH) ? readFileSync(HISTORY_PATH, 'utf8') : null;
  originalCanvasContent = existsSync(CANVAS_PATH) ? readFileSync(CANVAS_PATH, 'utf8') : null;
  originalLocalAppData = process.env.LOCALAPPDATA;
  isolatedLocalAppDataDir = mkdtempSync(join(tmpdir(), 'openmcp-diag-test-'));
  process.env.LOCALAPPDATA = isolatedLocalAppDataDir;
});

beforeEach(() => {
  writeEmptyHistory();
});

afterAll(() => {
  if (originalHistoryContent !== null) {
    mkdirSync(dirname(HISTORY_PATH), { recursive: true });
    writeFileSync(HISTORY_PATH, originalHistoryContent, 'utf8');
  } else if (existsSync(HISTORY_PATH)) {
    try {
      unlinkSync(HISTORY_PATH);
    } catch {
      // ignore
    }
  }

  if (originalCanvasContent !== null) {
    mkdirSync(dirname(CANVAS_PATH), { recursive: true });
    writeFileSync(CANVAS_PATH, originalCanvasContent, 'utf8');
  } else if (existsSync(CANVAS_PATH)) {
    try {
      unlinkSync(CANVAS_PATH);
    } catch {
      // ignore
    }
  }

  if (originalLocalAppData === undefined) {
    delete process.env.LOCALAPPDATA;
  } else {
    process.env.LOCALAPPDATA = originalLocalAppData;
  }

  if (isolatedLocalAppDataDir && existsSync(isolatedLocalAppDataDir)) {
    try {
      rmSync(isolatedLocalAppDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('BridgeDiagnosticsMCPTools & Multi-Platform DOM Adapter Contract Diagnostics', () => {
  test('1. getBridgeDiagnosticsMCPTools() exposes bridge_get_health, bridge_inspect_flow, and bridge_get_swarm_diagnostics with valid schemas', () => {
    const tools = getBridgeDiagnosticsMCPTools();
    expect(Array.isArray(tools)).toBe(true);

    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain('bridge_get_health');
    expect(toolNames).toContain('bridge_inspect_flow');
    expect(toolNames).toContain('bridge_get_swarm_diagnostics');

    for (const requiredName of [
      'bridge_get_health',
      'bridge_inspect_flow',
      'bridge_get_swarm_diagnostics',
    ]) {
      const tool = tools.find((t) => t.name === requiredName);
      expect(tool).toBeDefined();
      expect(typeof tool!.description).toBe('string');
      expect(tool!.description.length).toBeGreaterThan(20);
      expect(tool!.inputSchema.type).toBe('object');
      expect(typeof tool!.execute).toBe('function');
    }

    const inspectFlowTool = tools.find((t) => t.name === 'bridge_inspect_flow')!;
    expect(inspectFlowTool.inputSchema.properties).toHaveProperty('instanceId');
    expect(inspectFlowTool.inputSchema.properties).toHaveProperty('callId');
    expect(inspectFlowTool.inputSchema.properties).toHaveProperty('limit');
  });

  test('2. Privacy invariant: diagnostic tools never leak conversation content, prompts, cookies, or tokens', async () => {
    const tools = getBridgeDiagnosticsMCPTools();

    for (const tool of tools) {
      const descLower = tool.description.toLowerCase();
      expect(
        descLower.includes('never reads') ||
          descLower.includes('without exposing') ||
          descLower.includes('swarm-wide health summary'),
      ).toBe(true);
    }

    const swarmTool = tools.find((t) => t.name === 'bridge_get_swarm_diagnostics')!;
    const swarmOutput = await swarmTool.execute({});
    const parsedSwarm = JSON.parse(swarmOutput);

    expect(parsedSwarm).toHaveProperty('capturedAt');
    expect(parsedSwarm).toHaveProperty('instances');

    const serializedSwarm = JSON.stringify(parsedSwarm).toLowerCase();
    expect(serializedSwarm).not.toContain('cookie');
    expect(serializedSwarm).not.toContain('bearer ');
    expect(serializedSwarm).not.toContain('authorization');

    const healthTool = tools.find((t) => t.name === 'bridge_get_health')!;
    const healthOutput = await healthTool.execute({});
    const parsedHealth = JSON.parse(healthOutput);
    expect(parsedHealth.overallStatus).toBe('error');
    expect(JSON.stringify(parsedHealth).toLowerCase()).not.toContain('bearer ');

    const flowTool = tools.find((t) => t.name === 'bridge_inspect_flow')!;
    const flowOutput = await flowTool.execute({
      callId: '',
      limit: 10,
    });
    const parsedFlow = JSON.parse(flowOutput);
    expect(parsedFlow).toHaveProperty('overallStatus');
    expect(parsedFlow).toHaveProperty('events');
    expect(JSON.stringify(parsedFlow).toLowerCase()).not.toContain('cookie');
  });

  test('3. Recurring critical failures escalate to a Project Canvas blocker at threshold (>= 3) and reset to 0 upon recovery', async () => {
    const instanceId = `test-instance-escalation-${Date.now()}`;
    const platformId = 'test-platform';
    const criticalIssue = {
      code: 'adapter-selector-drift',
      message: 'Adapter selector drift: composer missing and MCP popover detached',
    };

    const first = await recordBridgeCriticalFailureOrRecovery(
      instanceId,
      platformId,
      false,
      criticalIssue,
    );
    expect(first.consecutiveFailures).toBe(1);
    expect(first.registeredBlockerId).toBeUndefined();

    const second = await recordBridgeCriticalFailureOrRecovery(
      instanceId,
      platformId,
      false,
      criticalIssue,
    );
    expect(second.consecutiveFailures).toBe(2);
    expect(second.registeredBlockerId).toBeUndefined();

    const third = await recordBridgeCriticalFailureOrRecovery(
      instanceId,
      platformId,
      false,
      criticalIssue,
    );
    expect(third.consecutiveFailures).toBe(3);
    expect(third.registeredBlockerId).toBeTruthy();

    const register = await readProjectCanvasRegister();
    const blocker = register.blockers.find(
      (item) => item.id === third.registeredBlockerId && item.status !== 'resolved',
    );
    expect(blocker).toBeDefined();
    expect(blocker!.title).toContain(instanceId);
    expect(blocker!.title).toContain(platformId);
    expect(blocker!.description).toContain(criticalIssue.message);

    const fourth = await recordBridgeCriticalFailureOrRecovery(
      instanceId,
      platformId,
      false,
      criticalIssue,
    );
    expect(fourth.consecutiveFailures).toBe(4);
    expect(fourth.registeredBlockerId).toBe(third.registeredBlockerId);

    const recovered = await recordBridgeCriticalFailureOrRecovery(
      instanceId,
      platformId,
      true,
    );
    expect(recovered.consecutiveFailures).toBe(0);
    expect(recovered.registeredBlockerId).toBeUndefined();

    const afterRecovery = await recordBridgeCriticalFailureOrRecovery(
      instanceId,
      platformId,
      false,
      criticalIssue,
    );
    expect(afterRecovery.consecutiveFailures).toBe(1);
  });

  test('4. Adapter Contract Diagnostics detects healthy contract, selector drift, zombie/stale-popover states, and strictly redacts sensitive text/tokens', async () => {
    const SECRET_PROMPT_TEXT =
      'SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK_998877 sk-proj-1234567890abcdefghijklmnop Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

    const makeRect = (w = 320, h = 48, left = 100, top = 500) => ({
      width: w,
      height: h,
      top,
      left,
      right: left + w,
      bottom: top + h,
    });

    const formContainer: any = {
      tagName: 'FORM',
      id: 'composer-form',
      className: 'chat-composer-form relative flex',
      isConnected: true,
      parentElement: null,
      children: [],
      getAttribute: (name: string) => (name === 'role' ? 'form' : null),
      hasAttribute: () => false,
      getBoundingClientRect: () => makeRect(600, 80),
      closest: (sel: string) => (sel === 'form' ? formContainer : null),
      contains: (target: any) =>
        target === composerEl || target === popoverEl || target === sendBtnEl,
      querySelectorAll: (sel: string) => {
        if (sel.includes('stop') || sel.includes('Stop') || sel.includes('Detener') || sel.includes('Cancel')) return [];
        if (sel.includes('send') || sel.includes('Send') || sel.includes('submit') || sel === 'button, [role="button"], input[type="submit"]') return [sendBtnEl];
        return [];
      },
    };

    const composerEl: any = {
      tagName: 'DIV',
      id: 'prompt-textarea',
      className: 'ProseMirror composer-input',
      isConnected: true,
      parentElement: formContainer,
      children: [],
      innerText: SECRET_PROMPT_TEXT,
      textContent: SECRET_PROMPT_TEXT,
      value: SECRET_PROMPT_TEXT,
      getAttribute: (name: string) => {
        if (name === 'contenteditable') return 'true';
        if (name === 'role') return 'textbox';
        if (name === 'aria-label') return `Message input ${SECRET_PROMPT_TEXT}`;
        if (name === 'data-testid') return 'composer-input-box';
        return null;
      },
      hasAttribute: (name: string) => name === 'contenteditable',
      getBoundingClientRect: () => makeRect(500, 44),
      closest: (sel: string) => (sel === 'form' ? formContainer : null),
      contains: () => false,
      querySelectorAll: () => [],
    };

    const popoverEl: any = {
      tagName: 'DIV',
      id: 'mcp-popover-container',
      className: 'mcp-popover-wrapper',
      isConnected: true,
      parentElement: formContainer,
      children: [{ tagName: 'BUTTON' }],
      childElementCount: 1,
      getAttribute: () => null,
      hasAttribute: () => false,
      getBoundingClientRect: () => makeRect(36, 36, 520, 504),
      closest: (sel: string) => (sel === 'form' ? formContainer : null),
      contains: () => false,
      querySelectorAll: () => [],
    };

    const sendBtnEl: any = {
      tagName: 'BUTTON',
      id: 'send-button',
      className: 'send-cta-btn',
      isConnected: true,
      parentElement: formContainer,
      children: [],
      getAttribute: (name: string) => {
        if (name === 'data-testid') return 'send-button';
        if (name === 'aria-label') return `Send message ${SECRET_PROMPT_TEXT}`;
        if (name === 'type') return 'submit';
        return null;
      },
      hasAttribute: () => false,
      getBoundingClientRect: () => makeRect(32, 32, 560, 506),
      closest: (sel: string) => (sel === 'form' ? formContainer : null),
      contains: () => false,
      querySelectorAll: () => [],
    };

    formContainer.children = [composerEl, popoverEl, sendBtnEl];

    // Set up global window mock for in-page adapter diagnostics
    const prevWindow = (globalThis as any).window;
    try {
      (globalThis as any).window = {
        location: { hostname: 'chatgpt.com', pathname: '/c/12345-67890-abcdef' },
        getComputedStyle: () => ({
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          pointerEvents: 'auto',
        }),
        dispatchEvent: () => true,
        pluginRegistry: {
          getActivePlugin: () => ({
            name: 'ChatGPTAdapter',
            version: '1.0.0',
            hostnames: ['chatgpt.com'],
            capabilities: ['insertText', 'submitForm', 'attachFile'],
            mcpPopoverContainer: popoverEl,
          }),
        },
      };

      const mockDocHealthy: any = {
        body: formContainer,
        getElementById: (id: string) => (id === 'mcp-popover-container' ? popoverEl : null),
        querySelectorAll: (sel: string) => {
          if (sel.includes('#prompt-textarea') || sel.includes('contenteditable')) return [composerEl];
          if (sel.includes('#mcp-popover-container')) return [popoverEl];
          if (sel.includes('send-button') || sel.includes('button[type="submit"]')) return [sendBtnEl];
          return [];
        },
      };

      const healthyReport = inspectActiveAdapterContract(mockDocHealthy);

      expect(healthyReport.status).toBe('ok');
      expect(healthyReport.adapter.activeAdapterName).toBe('ChatGPTAdapter');
      expect(healthyReport.adapter.expectedPlatformFamily).toBe('chatgpt');
      expect(healthyReport.composer.present).toBe(true);
      expect(healthyReport.composer.editable).toBe(true);
      expect(healthyReport.insertionPoint.popoverConnected).toBe(true);
      expect(healthyReport.insertionPoint.staleAdapterPopoverRefDetected).toBe(false);
      expect(healthyReport.actionButtons.sendButtonResolved).toBe(true);
      expect(healthyReport.actionButtons.actionButtonMode).toBe('send_ready');
      expect(healthyReport.driftDetected).toBe(false);
      expect(healthyReport.contractComplianceScore).toBeGreaterThanOrEqual(85);

      // Ensure secret prompt text and tokens were NEVER leaked in the report
      const serializedHealthy = JSON.stringify(healthyReport);
      expect(serializedHealthy).not.toContain('SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK_998877');
      expect(serializedHealthy).not.toContain('sk-proj-');
      expect(serializedHealthy).not.toContain('eyJhbGciOi');

      // Descriptor sanitizer must also redact tokens/secrets
      const safeDesc = buildSafeStructuralDescriptor(composerEl);
      expect(safeDesc).not.toContain('SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK_998877');

      // Simulate Selector Drift + Stale Disconnected Adapter Popover Reference
      const stalePopoverRef: any = {
        tagName: 'DIV',
        id: 'mcp-popover-container',
        isConnected: false,
      };
      let ensurePopoverCalled = false;
      const driftedPlugin: any = {
        name: 'ChatGPTAdapter',
        version: '1.0.0',
        hostnames: ['chatgpt.com'],
        capabilities: ['insertText', 'submitForm'],
        mcpPopoverContainer: stalePopoverRef,
        ensurePopover: () => {
          ensurePopoverCalled = true;
        },
      };
      (globalThis as any).window.pluginRegistry.getActivePlugin = () => driftedPlugin;

      const mockDocDrifted: any = {
        body: formContainer,
        getElementById: () => null,
        querySelectorAll: (sel: string) => {
          // Primary platform contract selectors fail
          if (sel.includes('#prompt-textarea')) return [];
          // Heuristic fallback structural scan finds candidates
          if (sel.includes('[contenteditable="true"]') || sel.includes('[role="textbox"]')) {
            return [composerEl];
          }
          if (sel.includes('button')) return [sendBtnEl];
          return [];
        },
      };

      const driftedReport = inspectActiveAdapterContract(mockDocDrifted);
      expect(driftedReport.driftDetected).toBe(true);
      expect(driftedReport.insertionPoint.staleAdapterPopoverRefDetected).toBe(true);
      expect(driftedReport.heuristicCandidates.length).toBeGreaterThan(0);

      const serializedDrifted = JSON.stringify(driftedReport);
      expect(serializedDrifted).not.toContain('SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK_998877');
      expect(serializedDrifted).not.toContain('sk-proj-');
      expect(serializedDrifted).not.toContain('eyJhbGciOi');

      const directCandidates = scanHeuristicDomCandidates(mockDocDrifted, null);
      expect(directCandidates.length).toBeGreaterThan(0);
      expect(JSON.stringify(directCandidates)).not.toContain(
        'SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK_998877',
      );

      registerGlobalAdapterContractDiagnostics();
      expect((globalThis as any).window.__openmcpAdapterDiagnostics).toBeDefined();
      expect(typeof (globalThis as any).window.__openmcpAdapterDiagnostics.inspect).toBe('function');
      expect(typeof (globalThis as any).window.__openmcpAdapterDiagnostics.heal).toBe('function');
      expect(getAdapterContractHistory().length).toBeGreaterThanOrEqual(2);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = prevWindow;
      }
    }
  });
});
