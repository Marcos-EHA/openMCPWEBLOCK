/**
 * Multi-Platform DOM Adapter Contract & Selector Drift Self-Diagnostics.
 *
 * Inspects the active adapter in `window.pluginRegistry` and verifies that the live host DOM
 * fulfills the platform selector contract:
 *  a) Presence, visibility, editability, and non-occlusion of the composer/editor
 *     (`contenteditable`, `textarea`, `role="textbox"`).
 *  b) Resolution of the control insertion point (`#mcp-popover-container`), detection of stale
 *     cached references inside the adapter instance, and structural proximity to the composer.
 *  c) Resolution of action buttons (Send / Stop / Voice / Attach), action button state machine,
 *     and detection of selector ambiguity, collision, or absence.
 *  d) Privacy-preserving structural heuristic scan when selector drift occurs (inspecting ONLY `tagName`,
 *     `role`, `type`, truncated generic UI `aria-label`, or `data-testid` — NEVER conversation text, prompts,
 *     input values, cookies, or tokens).
 *
 * Exposes `window.__openmcpAdapterDiagnostics = { inspect, heal, mitigate, scanCandidates, getHistory }`.
 */

export type AdapterDiagnosticStatus = 'ok' | 'warning' | 'error' | 'critical';

export type ComposerZombieState =
  | 'none'
  | 'locked_readonly'
  | 'zero_bounds_hidden'
  | 'detached_node'
  | 'inert_or_pointer_blocked'
  | 'occluded_by_modal_or_challenge';

export type ActionButtonMode =
  | 'send_ready'
  | 'send_disabled'
  | 'stop_streaming'
  | 'voice_or_alternate_idle'
  | 'missing';

export interface StructuralDomCandidate {
  category: 'composer' | 'send_button' | 'stop_button' | 'insertion_anchor';
  tagName: string;
  role: string | null;
  type: string | null;
  contentEditable: string | null;
  dataTestId: string | null;
  genericAriaLabel: string | null;
  inForm: boolean;
  visible: boolean;
  disabled: boolean;
  structuralDepthFromComposer: number | null;
  suggestedSelector: string;
  confidence: number;
}

export interface SelectorResolutionCheck {
  contractKey: 'composer' | 'insertion_point' | 'send_button' | 'stop_button';
  configuredSelectors: string[];
  matchedCount: number;
  visibleMatchedCount: number;
  ambiguous: boolean;
  drifted: boolean;
  primarySelectorMatched: boolean;
  fallbackSelectorUsed: string | null;
  matchedDescriptor: string | null;
  notes: string[];
}

export interface ComposerContractCheck {
  present: boolean;
  visible: boolean;
  editable: boolean;
  tagName: string | null;
  role: string | null;
  contentEditable: string | null;
  inForm: boolean;
  ambiguousComposerCount: number;
  hiddenTrapTextareaCount: number;
  blockingOverlayDetected: boolean;
  zombieState: ComposerZombieState;
  descriptor: string | null;
}

export interface InsertionPointContractCheck {
  popoverPresent: boolean;
  popoverConnected: boolean;
  popoverVisible: boolean;
  staleAdapterPopoverRefDetected: boolean;
  /** #mcp-popover-container is connected but has no children: React mount failed or was wiped by an SPA re-render. */
  emptyPopoverShellDetected: boolean;
  /** data-adapter on #mcp-popover-container belongs to a different adapter than the active one. */
  popoverAdapterMismatch: boolean;
  /** False for adapters that never mount a popover (DefaultAdapter, ChatHub): absence is not a failure. */
  popoverExpected: boolean;
  structuralDistanceToComposer: number | null;
  pixelDistanceToComposer: number | null;
  structurallyAdjacent: boolean;
  orphanedFromComposer: boolean;
  anchorDescriptor: string | null;
}

export interface ActionButtonsContractCheck {
  actionButtonMode: ActionButtonMode;
  sendButtonResolved: boolean;
  sendButtonVisible: boolean;
  sendButtonDisabled: boolean | null;
  sendButtonAmbiguousCount: number;
  stopButtonResolved: boolean;
  stopButtonVisible: boolean;
  voiceButtonVisible: boolean;
  sendStopSelectorCollision: boolean;
  attachButtonResolved: boolean;
  sendDescriptor: string | null;
  stopDescriptor: string | null;
}

export interface AdapterRegistryContractCheck {
  registryAvailable: boolean;
  activeAdapterName: string | null;
  activeAdapterVersion: string | null;
  activeAdapterStatus: string;
  expectedPlatformFamily: string;
  adapterHostnameMatched: boolean;
  isFallbackDefaultAdapter: boolean;
  capabilities: string[];
  /** False when the active adapter's isSupported() rejects the current route (e.g. Arena /leaderboard, ChatX /). */
  routeSupported: boolean;
}

export interface AdapterContractDiagnosticReport {
  capturedAt: number;
  hostname: string;
  status: AdapterDiagnosticStatus;
  contractComplianceScore: number;
  confidenceScore: number;
  summary: string;
  driftDetected: boolean;
  driftedContracts: Array<'composer' | 'insertion_point' | 'send_button' | 'stop_button'>;
  driftSummary: string;
  rootCause: string | null;
  recommendations: string[];
  adapter: AdapterRegistryContractCheck;
  composer: ComposerContractCheck;
  insertionPoint: InsertionPointContractCheck;
  actionButtons: ActionButtonsContractCheck;
  selectorChecks: SelectorResolutionCheck[];
  heuristicCandidates: StructuralDomCandidate[];
  temporalCorrelation: {
    inspectionCount: number;
    composerRemountCount: number;
    popoverDetachCount: number;
    recurringDriftDetected: boolean;
  };
}

export interface AdapterContractHealResult {
  healedAt: number;
  applied: boolean;
  actionsTaken: string[];
  reportBefore: AdapterContractDiagnosticReport;
  reportAfter: AdapterContractDiagnosticReport;
}

interface PlatformSelectorProfile {
  family: string;
  hostPattern: RegExp;
  composerSelectors: string[];
  sendSelectors: string[];
  stopSelectors: string[];
  insertionSelectors: string[];
}

const PLATFORM_SELECTOR_PROFILES: PlatformSelectorProfile[] = [
  {
    family: 'chatgpt',
    hostPattern: /(^|\.)chatgpt\.com$|(^|\.)chat\.openai\.com$/i,
    composerSelectors: [
      '#prompt-textarea',
      '#mobile-composer-prompt',
      '.ProseMirror[contenteditable="true"]',
      'div[contenteditable="true"][data-id*="prompt"]',
    ],
    sendSelectors: [
      'button[data-testid="send-button"]',
      'button[data-testid="composer-send-button"]',
      'form button[type="submit"]',
      'button[aria-label*="Send" i]',
    ],
    stopSelectors: [
      'button[data-testid="stop-button"]',
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Detener" i]',
    ],
    insertionSelectors: [
      '[data-testid="composer-footer-actions"]',
      '[data-testid="composer-plus-btn"]',
      '[grid-area="leading"]',
    ],
  },
  {
    family: 'claude',
    hostPattern: /(^|\.)claude\.ai$/i,
    composerSelectors: [
      'div.ProseMirror[contenteditable="true"]',
      '[data-testid="chat-input"]',
      'fieldset [contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
    ],
    sendSelectors: [
      'button[aria-label*="Send" i]',
      'button[aria-label*="Enviar" i]',
      'fieldset button[type="button"]:last-of-type',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Detener" i]',
    ],
    insertionSelectors: [
      'fieldset',
      '[data-testid="chat-input-grid-container"]',
    ],
  },
  {
    family: 'gemini',
    hostPattern: /(^|\.)gemini\.google\.com$/i,
    composerSelectors: [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      'textarea',
    ],
    sendSelectors: [
      'button.send-button',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Enviar" i]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
      'button.stop-button',
    ],
    insertionSelectors: [
      '.input-buttons-wrapper-bottom',
      'rich-textarea',
    ],
  },
  {
    family: 'arena',
    hostPattern: /(^|\.)lmarena\.ai$|(^|\.)arena\.ai$|(^|\.)chat\.lmsys\.org$/i,
    composerSelectors: [
      'form .ProseMirror[contenteditable]',
      'form textarea[name="message"]',
      'textarea[name="message"]',
      'form [contenteditable="true"]',
    ],
    sendSelectors: [
      'form button[type="submit"]',
      'form button[aria-label*="Send" i]',
      'form button[data-testid*="send" i]',
    ],
    stopSelectors: [
      'form button[aria-label*="Stop" i]',
      'form button[data-testid*="stop" i]',
    ],
    insertionSelectors: [
      'form',
    ],
  },
  {
    family: 'deepseek',
    hostPattern: /(^|\.)chat\.deepseek\.com$/i,
    composerSelectors: [
      'textarea#chat-input',
      'textarea',
      '[contenteditable="true"][role="textbox"]',
    ],
    sendSelectors: [
      'div[role="button"][aria-disabled]',
      'button[type="submit"]',
      'button[aria-label*="Send" i]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      'textarea#chat-input',
    ],
  },
  {
    family: 'grok',
    hostPattern: /(^|\.)grok\.com$/i,
    composerSelectors: [
      'textarea',
      'div.ProseMirror[contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
    ],
    sendSelectors: [
      'button[type="submit"]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Submit" i]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      'form',
    ],
  },
  {
    family: 'perplexity',
    hostPattern: /(^|\.)perplexity\.ai$/i,
    composerSelectors: [
      'textarea[placeholder]',
      '#ask-input',
      '[contenteditable="true"][role="textbox"]',
      'textarea',
    ],
    sendSelectors: [
      'button[aria-label*="Submit" i]',
      'button[aria-label*="Send" i]',
      'button[type="submit"]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      'textarea',
    ],
  },
  {
    family: 'aistudio',
    hostPattern: /(^|\.)aistudio\.google\.com$/i,
    composerSelectors: [
      'ms-autosize-textarea textarea',
      'textarea',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      'button[type="submit"]',
      'run-button button',
      'button[aria-label*="Run" i]',
      'button[aria-label*="Send" i]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      'ms-prompt-input-wrapper',
      'footer',
    ],
  },
  {
    family: 'kimi',
    hostPattern: /(^|\.)kimi\.(com|ai)$|(^|\.)kimi\.moonshot\.cn$/i,
    composerSelectors: [
      '.chat-input-editor[contenteditable="true"]',
      'div[contenteditable="true"][data-lexical-editor="true"]',
      '[contenteditable="true"][role="textbox"]',
      'textarea',
    ],
    sendSelectors: [
      '.send-button',
      '.send-button-container:not(.disabled) .send-button',
      'button[aria-label*="Send" i]',
      'button[type="submit"]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      '.chat-editor-action .right-area',
      '.chat-editor-action',
      '.chat-input-actions',
      'form',
    ],
  },
  {
    family: 'qwen',
    hostPattern: /(^|\.)(chat\.)?qwen\.ai$/i,
    composerSelectors: [
      'textarea.message-input-textarea',
      'textarea#chat-input',
      'textarea.chat-input',
      'textarea',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      'button.omni-button-content-btn',
      'div.message-input-right-button-send button',
      'button.send-button',
      'div.chat-prompt-send-button button',
      '#send-message-button',
      'button[type="submit"]',
      'button[aria-label*="Send" i]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      'div.message-input-right-button',
      'div.action-bar-left-btns',
      'div.action-bar-left',
      'div.prompt-input-action-bar',
      'form',
    ],
  },
  {
    family: 'mistral',
    hostPattern: /(^|\.)chat\.mistral\.ai$/i,
    composerSelectors: [
      'textarea',
      'div.ProseMirror[contenteditable="true"]',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      'button[type="submit"]',
      'button[aria-label*="Send" i]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      'form',
    ],
  },
  {
    family: 'openrouter',
    hostPattern: /(^|\.)openrouter\.ai$/i,
    composerSelectors: [
      'textarea',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      'button[type="submit"]',
      'button[aria-label*="Send" i]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      'form',
    ],
  },
  {
    family: 't3chat',
    hostPattern: /(^|\.)t3\.chat$/i,
    composerSelectors: [
      'textarea',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      'button[type="submit"]',
      'button[aria-label*="Send" i]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      'form',
    ],
  },
  {
    family: 'zai',
    hostPattern: /(^|\.)z\.ai$/i,
    composerSelectors: [
      'textarea#chat-input',
      'textarea',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      'button#send-message-button',
      'button[type="submit"]',
      'button[aria-label*="Send" i]',
    ],
    stopSelectors: [
      'button[aria-label*="Stop" i]',
    ],
    insertionSelectors: [
      'form',
    ],
  },
];

const GENERIC_COMPOSER_SELECTORS = [
  '#prompt-textarea',
  'div.ProseMirror[contenteditable="true"]',
  '[contenteditable="true"][role="textbox"]',
  'form textarea[name="message"]',
  'form [contenteditable="true"]',
  'textarea:not([name*="recaptcha" i]):not([aria-hidden="true"])',
  '[contenteditable="true"]',
  '[role="textbox"]',
];

const GENERIC_SEND_SELECTORS = [
  'button[data-testid="send-button"]',
  'button[data-testid*="send" i]',
  'form button[type="submit"]',
  'button[type="submit"]',
  'button[aria-label*="Send" i]',
  'button[aria-label*="Enviar" i]',
  'button[aria-label*="Submit" i]',
];

const GENERIC_STOP_SELECTORS = [
  'button[data-testid="stop-button"]',
  'button[data-testid*="stop" i]',
  'button[aria-label*="Stop" i]',
  'button[aria-label*="Detener" i]',
  'button[aria-label*="Cancel" i]',
  'button[title*="Stop" i]',
];

const SAFE_UI_ARIA_PATTERN =
  /^(send|submit|stop|cancel|abort|attach|upload|add|plus|run|voice|audio|mic|microphone|search|tools|settings|menu|close|open|enviar|detener|cancelar|adjuntar|subir|añadir|agregar)(\b|\s|$)/i;

const MAX_HISTORY_ENTRIES = 25;
const diagnosticHistory: AdapterContractDiagnosticReport[] = [];
let lastObservedComposerRef: WeakRef<Element> | null = null;
let composerRemountCount = 0;
let popoverDetachCount = 0;
let lastPopoverConnectedState = false;

/**
 * Sanitize `data-testid` or structural attributes so they never leak dynamic tokens, UUIDs, or user strings.
 */
function sanitizeStructuralId(raw: string | null | undefined, maxLen = 36): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/\s/.test(trimmed)) return null;
  if (/[A-Za-z0-9_-]{32,}/.test(trimmed) && /\d/.test(trimmed)) {
    return trimmed.replace(/[0-9a-f]{8,}/gi, '<id>').slice(0, maxLen);
  }
  const cleaned = trimmed.replace(/[^a-zA-Z0-9_:-]/g, '').slice(0, maxLen);
  return cleaned || null;
}

/**
 * Strictly sanitize `aria-label` so ONLY short generic UI action labels are returned.
 * Never returns conversation text, user prompt fragments, filenames, or arbitrary strings.
 */
export function sanitizeGenericAriaLabel(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (normalized.length > 32) {
    const firstWordMatch = normalized.match(SAFE_UI_ARIA_PATTERN);
    return firstWordMatch ? firstWordMatch[1]!.toLowerCase() : null;
  }
  if (!SAFE_UI_ARIA_PATTERN.test(normalized)) {
    return null;
  }
  const safePrefix = normalized.split(/[:"'\n\r(]/)[0]?.trim() ?? '';
  if (!safePrefix || safePrefix.length > 28) return null;
  return safePrefix;
}

/**
 * Build a purely structural descriptor for a DOM element.
 * NEVER reads textContent, innerText, value, innerHTML, or sensitive attributes.
 */
export function buildSafeStructuralDescriptor(el: Element | null | undefined): string | null {
  if (!el) return null;
  const tag = el.tagName.toLowerCase();
  const parts: string[] = [tag];

  const id = sanitizeStructuralId(el.getAttribute('id'), 28);
  if (id) {
    parts.push(`#${id}`);
  }

  const SAFE_CLASS_TOKENS = [
    'ProseMirror',
    'tiptap',
    'ql-editor',
    'send-button',
    'stop-button',
    'composer-parent',
    'composer-footer-actions',
    'function-block',
  ];
  for (const token of SAFE_CLASS_TOKENS) {
    if (el.classList?.contains(token)) {
      parts.push(`.${token}`);
    }
  }

  const role = sanitizeStructuralId(el.getAttribute('role'), 20);
  if (role) parts.push(`[role="${role}"]`);

  const type = sanitizeStructuralId(el.getAttribute('type'), 16);
  if (type) parts.push(`[type="${type}"]`);

  const ce = el.getAttribute('contenteditable');
  if (ce !== null) {
    parts.push(`[contenteditable="${ce === 'false' ? 'false' : 'true'}"]`);
  }

  const testId = sanitizeStructuralId(el.getAttribute('data-testid'), 32);
  if (testId) parts.push(`[data-testid="${testId}"]`);

  const ariaLabel = sanitizeGenericAriaLabel(el.getAttribute('aria-label'));
  if (ariaLabel) parts.push(`[aria-label~="${ariaLabel}"]`);

  return parts.join('');
}

function isElementVisible(el: Element | null | undefined): boolean {
  if (!el || typeof (el as any).getBoundingClientRect !== 'function') return false;
  if ((el as any).isConnected === false) return false;
  try {
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) {
        return false;
      }
    }
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      return Boolean(typeof document !== 'undefined' && document.hidden && (el as any).offsetParent !== null);
    }
    return true;
  } catch {
    return false;
  }
}

function hasInertOrPointerBlockedAncestor(el: Element | null): boolean {
  let curr: Element | null = el;
  let depth = 0;
  while (curr && depth < 8) {
    if (curr.getAttribute('inert') !== null || curr.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    try {
      const style = window.getComputedStyle(curr);
      if (style.pointerEvents === 'none') return true;
    } catch {
      // Ignore
    }
    curr = curr.parentElement;
    depth++;
  }
  return false;
}

function detectBlockingModalOrChallenge(doc: Document): boolean {
  try {
    const challengeNodes = safeQueryAll(
      doc,
      'iframe[src*="challenges.cloudflare"], iframe[src*="turnstile"], #challenge-running, [data-testid="modal-no-auth"]',
    );
    if (challengeNodes.some(isElementVisible)) return true;
  } catch {
    // Ignore
  }
  return false;
}

function isTrapOrHiddenTextarea(el: Element): boolean {
  if (el.tagName !== 'TEXTAREA') return false;
  const name = (el.getAttribute('name') || '').toLowerCase();
  const id = (el.getAttribute('id') || '').toLowerCase();
  if (name.includes('recaptcha') || id.includes('recaptcha') || name.includes('turnstile')) {
    return true;
  }
  if (el.getAttribute('aria-hidden') === 'true') return true;
  return false;
}

function isComposerEditable(el: Element): boolean {
  if (!el || typeof el.getAttribute !== 'function') return false;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const input = el as HTMLTextAreaElement | HTMLInputElement;
    return !input.disabled && !input.readOnly && el.getAttribute('aria-disabled') !== 'true';
  }
  const ce = el.getAttribute('contenteditable');
  if (ce === 'false') return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  return true;
}

function isStopLikeButton(btn: Element): boolean {
  const testId = (btn.getAttribute('data-testid') || '').toLowerCase();
  const aria = sanitizeGenericAriaLabel(btn.getAttribute('aria-label'))?.toLowerCase() || '';
  const title = sanitizeGenericAriaLabel(btn.getAttribute('title'))?.toLowerCase() || '';
  if (/\b(stop|detener|cancel|cancelar|abort)\b/.test(`${testId} ${aria} ${title}`)) {
    return true;
  }
  try {
    if (typeof (btn as any).querySelector === 'function') {
      const svg = (btn as any).querySelector('svg');
      if (svg && typeof svg.querySelector === 'function' && svg.querySelector('rect') && !svg.querySelector('path')) {
        return true;
      }
    }
  } catch {
    // Ignore non-DOM mock elements in headless tests
  }
  return false;
}

function isVoiceLikeButton(btn: Element): boolean {
  const testId = (btn.getAttribute('data-testid') || '').toLowerCase();
  const aria = sanitizeGenericAriaLabel(btn.getAttribute('aria-label'))?.toLowerCase() || '';
  const title = sanitizeGenericAriaLabel(btn.getAttribute('title'))?.toLowerCase() || '';
  return /\b(voice|audio|mic|microphone)\b/.test(`${testId} ${aria} ${title}`);
}

function isSendLikeButton(btn: Element): boolean {
  if (isStopLikeButton(btn) || isVoiceLikeButton(btn)) return false;
  const type = (btn.getAttribute('type') || '').toLowerCase();
  const testId = (btn.getAttribute('data-testid') || '').toLowerCase();
  const aria = sanitizeGenericAriaLabel(btn.getAttribute('aria-label'))?.toLowerCase() || '';
  const title = sanitizeGenericAriaLabel(btn.getAttribute('title'))?.toLowerCase() || '';
  if (type === 'submit') return true;
  if (/\b(send|enviar|submit|run)\b/.test(`${testId} ${aria} ${title}`)) {
    return true;
  }
  return false;
}

function isAttachLikeButton(btn: Element): boolean {
  const testId = (btn.getAttribute('data-testid') || '').toLowerCase();
  const aria = sanitizeGenericAriaLabel(btn.getAttribute('aria-label'))?.toLowerCase() || '';
  const title = sanitizeGenericAriaLabel(btn.getAttribute('title'))?.toLowerCase() || '';
  return /\b(attach|upload|add|plus|adjuntar|subir|añadir|agregar)\b/.test(`${testId} ${aria} ${title}`);
}

/**
 * Compute the structural DOM tree distance (edges through the Lowest Common Ancestor)
 * between two elements. Returns null if either is disconnected.
 */
export function computeStructuralDomDistance(a: Element | null, b: Element | null): number | null {
  if (!a || !b || !a.isConnected || !b.isConnected) return null;
  if (a === b) return 0;

  const ancestorsA = new Map<Element, number>();
  let currA: Element | null = a;
  let depthA = 0;
  while (currA) {
    ancestorsA.set(currA, depthA);
    currA = currA.parentElement;
    depthA++;
  }

  let currB: Element | null = b;
  let depthB = 0;
  while (currB) {
    const distA = ancestorsA.get(currB);
    if (distA !== undefined) {
      return distA + depthB;
    }
    currB = currB.parentElement;
    depthB++;
  }
  return null;
}

function computePixelDistance(a: Element | null, b: Element | null): number | null {
  if (!a || !b) return null;
  try {
    const rectA = a.getBoundingClientRect();
    const rectB = b.getBoundingClientRect();
    if ((rectA.width === 0 && rectA.height === 0) || (rectB.width === 0 && rectB.height === 0)) {
      return null;
    }
    const cxA = rectA.left + rectA.width / 2;
    const cyA = rectA.top + rectA.height / 2;
    const cxB = rectB.left + rectB.width / 2;
    const cyB = rectB.top + rectB.height / 2;
    return Math.round(Math.hypot(cxA - cxB, cyA - cyB));
  } catch {
    return null;
  }
}

function safeQueryAll(root: Document | Element, selector: string): Element[] {
  if (!selector || !selector.trim()) return [];
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return [];
  }
}

function extractAdapterSelectors(activePlugin: any, profile: PlatformSelectorProfile | null): {
  composer: string[];
  send: string[];
  stop: string[];
  insertion: string[];
} {
  const rawSelectors: Record<string, string> = {
    ...(activePlugin?.fallbackSelectors && typeof activePlugin.fallbackSelectors === 'object'
      ? activePlugin.fallbackSelectors
      : {}),
    ...(activePlugin?.config?.selectors && typeof activePlugin.config.selectors === 'object'
      ? (Object.fromEntries(
          Object.entries(activePlugin.config.selectors as Record<string, unknown>)
            .filter(([, v]) => typeof v === 'string')
            .map(([k, v]) => [k.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase(), v as string]),
        ) as Record<string, string>)
      : {}),
    ...(activePlugin?.selectors && typeof activePlugin.selectors === 'object' ? activePlugin.selectors : {}),
    ...(activePlugin?.config?.customSelectors && typeof activePlugin.config.customSelectors === 'object'
      ? activePlugin.config.customSelectors
      : {}),
  };

  const splitSel = (val: unknown): string[] =>
    typeof val === 'string'
      ? val
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
      : [];

  const adapterComposer = [
    ...splitSel(rawSelectors.CHAT_INPUT),
    ...splitSel(rawSelectors.COMPOSER_INPUT),
    ...splitSel(rawSelectors.PROMPT_INPUT),
    ...splitSel(rawSelectors.TEXTAREA),
  ];
  const adapterSend = [
    ...splitSel(rawSelectors.SUBMIT_BUTTON),
    ...splitSel(rawSelectors.SEND_BUTTON),
  ];
  const adapterStop = [
    ...splitSel(rawSelectors.STOP_BUTTON),
  ];
  const adapterInsertion = [
    ...splitSel(rawSelectors.BUTTON_INSERTION_CONTAINER),
    ...splitSel(rawSelectors.INSERTION_POINT),
    ...splitSel(rawSelectors.FALLBACK_INSERTION),
  ];

  const dedupe = (items: string[]) => Array.from(new Set(items.filter(Boolean)));

  return {
    composer: dedupe([
      ...adapterComposer,
      ...(profile?.composerSelectors ?? []),
      ...GENERIC_COMPOSER_SELECTORS,
    ]),
    send: dedupe([
      ...adapterSend,
      ...(profile?.sendSelectors ?? []),
      ...GENERIC_SEND_SELECTORS,
    ]),
    stop: dedupe([
      ...adapterStop,
      ...(profile?.stopSelectors ?? []),
      ...GENERIC_STOP_SELECTORS,
    ]),
    insertion: dedupe([
      '#mcp-popover-container',
      ...adapterInsertion,
      ...(profile?.insertionSelectors ?? []),
    ]),
  };
}

/**
 * Performs a privacy-safe structural heuristic scan of the DOM when selector drift is suspected
 * or to discover candidate composer/action elements near the composer root.
 * NEVER reads textContent, innerText, value, or sensitive attributes.
 */
export function scanHeuristicDomCandidates(doc: Document = document, composerAnchor?: Element | null): StructuralDomCandidate[] {
  const candidates: StructuralDomCandidate[] = [];
  const seen = new Set<Element>();

  const pushCandidate = (
    el: Element,
    category: StructuralDomCandidate['category'],
    baseConfidence: number,
  ) => {
    if (seen.has(el)) return;
    if (el.closest('#mcp-sidebar-shadow-host') || el.closest('#mcp-popover-container')) return;
    seen.add(el);

    const tagName = el.tagName.toLowerCase();
    const role = sanitizeStructuralId(el.getAttribute('role'), 20);
    const type = sanitizeStructuralId(el.getAttribute('type'), 16);
    const contentEditable = el.getAttribute('contenteditable');
    const dataTestId = sanitizeStructuralId(el.getAttribute('data-testid'), 32);
    const genericAriaLabel = sanitizeGenericAriaLabel(el.getAttribute('aria-label'));
    const inForm = Boolean(el.closest('form'));
    const visible = isElementVisible(el);
    const disabled =
      (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true';
    const structuralDepthFromComposer = composerAnchor
      ? computeStructuralDomDistance(composerAnchor, el)
      : null;

    const suggestedSelector = buildSafeStructuralDescriptor(el) || tagName;
    let confidence = baseConfidence;
    if (visible) confidence += 15;
    if (inForm) confidence += 10;
    if (dataTestId) confidence += 10;
    if (genericAriaLabel) confidence += 8;
    if (structuralDepthFromComposer !== null && structuralDepthFromComposer <= 5) {
      confidence += 12;
    }

    candidates.push({
      category,
      tagName,
      role,
      type,
      contentEditable: contentEditable !== null ? (contentEditable === 'false' ? 'false' : 'true') : null,
      dataTestId,
      genericAriaLabel,
      inForm,
      visible,
      disabled,
      structuralDepthFromComposer,
      suggestedSelector,
      confidence: Math.min(99, Math.max(10, confidence)),
    });
  };

  // 1. Scan structural composer candidates
  const editorNodes = safeQueryAll(
    doc,
    '[contenteditable="true"], [contenteditable=""], textarea, [role="textbox"]',
  );
  for (const node of editorNodes) {
    if (isTrapOrHiddenTextarea(node)) continue;
    pushCandidate(node, 'composer', 60);
  }

  // 2. Scan structural button candidates near the composer form/container or globally
  const scopeRoot =
    composerAnchor?.closest('form') ||
    composerAnchor?.parentElement?.parentElement?.parentElement ||
    doc;
  const buttonNodes = safeQueryAll(scopeRoot, 'button, [role="button"], input[type="submit"]');
  for (const btn of buttonNodes.slice(0, 40)) {
    if (isStopLikeButton(btn)) {
      pushCandidate(btn, 'stop_button', 65);
    } else if (isSendLikeButton(btn)) {
      pushCandidate(btn, 'send_button', 65);
    } else if (isAttachLikeButton(btn)) {
      pushCandidate(btn, 'insertion_anchor', 55);
    } else if (btn.closest('form') && isElementVisible(btn)) {
      pushCandidate(btn, 'send_button', 40);
    }
  }

  return candidates
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 16);
}

/**
 * Patterns for build-time generated class names that change on every deploy of the host platform
 * (DeepSeek `.ec4f5d61`, GitHub Copilot `ChatInput-module__toolbarLeft--cjV2H`, Grok `.css-146c3p1` / `.r-30o5oe`).
 * Selectors that depend on them are drift-prone by construction, unlike role/data-testid/aria based selectors.
 */
const HASHED_CLASS_SELECTOR_PATTERNS: RegExp[] = [
  /\.(?=[a-f_]*\d)_?[a-f0-9]{7,8}(?![\w-])/i,
  /[A-Za-z]+-module__[\w]+--[A-Za-z0-9_-]{4,8}/,
  /\.css-[a-z0-9]{5,8}(?![\w-])/i,
  /\.r-[a-z0-9]{5,8}(?![\w-])/,
];

/**
 * Returns the selectors that rely on volatile hashed class names. Pure string analysis: it never touches the DOM.
 */
export function findFragileSelectors(selectors: string[]): string[] {
  const fragile: string[] = [];
  for (const sel of selectors) {
    if (typeof sel !== 'string') continue;
    if (HASHED_CLASS_SELECTOR_PATTERNS.some(re => re.test(sel))) fragile.push(sel);
  }
  return fragile;
}

/**
 * Inspects the active adapter in `window.pluginRegistry` and the current DOM
 * to verify selector contract compliance and detect selector drift.
 */
export function inspectActiveAdapterContract(doc: Document = document): AdapterContractDiagnosticReport {
  const now = Date.now();
  const hostname = typeof window !== 'undefined' ? window.location?.hostname || 'unknown' : 'unknown';
  const profile = PLATFORM_SELECTOR_PROFILES.find(p => p.hostPattern.test(hostname)) ?? null;

  // 1. Inspect PluginRegistry & active adapter
  const registry = typeof window !== 'undefined' ? (window as any).pluginRegistry : null;
  const activePlugin = registry && typeof registry.getActivePlugin === 'function' ? registry.getActivePlugin() : null;
  const activeAdapterName: string | null = activePlugin?.name ?? null;
  const activeAdapterVersion: string | null = activePlugin?.version ?? null;
  let activeAdapterStatus = 'missing';
  if (activePlugin) {
    try {
      activeAdapterStatus =
        typeof activePlugin.getStatus === 'function' ? String(activePlugin.getStatus()) : 'active';
    } catch {
      activeAdapterStatus = 'error';
    }
  }

  const hostnamesList: Array<string | RegExp> = Array.isArray(activePlugin?.hostnames)
    ? activePlugin.hostnames
    : [];
  const adapterHostnameMatched = Boolean(
    activePlugin &&
      (hostnamesList.length === 0 ||
        hostnamesList.some(pattern =>
          typeof pattern === 'string'
            ? hostname.toLowerCase().includes(pattern.toLowerCase())
            : pattern instanceof RegExp
              ? pattern.test(hostname)
              : false,
        )),
  );
  const isFallbackDefaultAdapter = Boolean(
    activeAdapterName && /defaultadapter/i.test(activeAdapterName) && profile !== null,
  );
  const capabilities: string[] = Array.isArray(activePlugin?.capabilities)
    ? activePlugin.capabilities.map(String)
    : [];

  // Path gating: Arena (/text/direct, /c/<id>) and ChatX (/es/gpt) only support specific routes.
  // On other routes (/leaderboard, /login, /) a missing composer is expected, not selector drift.
  let routeSupported = true;
  try {
    if (activePlugin && typeof (activePlugin as any).isSupported === 'function') {
      routeSupported = (activePlugin as any).isSupported() !== false;
    }
  } catch {
    routeSupported = true;
  }

  const selectorSet = extractAdapterSelectors(activePlugin, profile);

  // 2. Evaluate Composer / Editor Contract (a)
  const allTextareas = safeQueryAll(doc, 'textarea');
  const hiddenTrapTextareaCount = allTextareas.filter(isTrapOrHiddenTextarea).length;
  const blockingOverlayDetected = detectBlockingModalOrChallenge(doc);

  let matchedComposer: Element | null = null;
  let composerPrimaryMatched = false;
  let composerFallbackUsed: string | null = null;
  const allMatchedComposers = new Set<Element>();
  const visibleMatchedComposers = new Set<Element>();

  selectorSet.composer.forEach((sel, idx) => {
    const matches = safeQueryAll(doc, sel).filter(el => !isTrapOrHiddenTextarea(el));
    for (const el of matches) {
      allMatchedComposers.add(el);
      if (isElementVisible(el)) {
        visibleMatchedComposers.add(el);
        if (!matchedComposer) {
          matchedComposer = el;
          if (idx === 0) composerPrimaryMatched = true;
          else composerFallbackUsed = sel;
        }
      }
    }
  });

  // Multi-editor disambiguation (e.g. Arena inline message editors next to the main composer): the first
  // selector match is not necessarily the real composer. Score each visible candidate with structural signals only.
  if (visibleMatchedComposers.size > 1) {
    const popoverHint = doc.getElementById('mcp-popover-container');
    const SEND_HINT_SELECTOR =
      'button[type="submit"], button[data-testid*="send" i], button[aria-label*="send" i], button[aria-label*="enviar" i]';
    const candidates = Array.from(visibleMatchedComposers);
    const bottoms = candidates.map(el => {
      try {
        return el.getBoundingClientRect().bottom;
      } catch {
        return 0;
      }
    });
    const maxBottom = Math.max(...bottoms);
    let bestEl = null as Element | null;
    let bestScore = -Infinity;
    candidates.forEach((el, i) => {
      let score = 0;
      try {
        if (isComposerEditable(el)) score += 3;
        const form: any = el.closest('form');
        if (form) {
          score += 1;
          if (popoverHint && typeof form.contains === 'function' && form.contains(popoverHint)) score += 4;
          if (typeof form.querySelectorAll === 'function' && form.querySelectorAll(SEND_HINT_SELECTOR).length > 0) {
            score += 3;
          }
        }
        if (bottoms[i] === maxBottom) score += 2;
      } catch {
        // Structural probing is best-effort; keep the candidate with a neutral score.
      }
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    });
    if (bestEl && bestEl !== matchedComposer) {
      matchedComposer = bestEl;
    }
  }

  if (!matchedComposer && allMatchedComposers.size > 0) {
    matchedComposer = Array.from(allMatchedComposers)[0] ?? null;
  }

  if (matchedComposer) {
    const prevComposer = lastObservedComposerRef?.deref() ?? null;
    if (prevComposer && prevComposer !== matchedComposer && !prevComposer.isConnected) {
      composerRemountCount++;
    }
    lastObservedComposerRef = new WeakRef(matchedComposer);
  }

  const composerVisible = isElementVisible(matchedComposer);
  const composerEditable = matchedComposer ? isComposerEditable(matchedComposer) : false;
  const pointerBlocked = matchedComposer ? hasInertOrPointerBlockedAncestor(matchedComposer) : false;

  let zombieState: ComposerZombieState = 'none';
  if (matchedComposer) {
    if (!matchedComposer.isConnected) zombieState = 'detached_node';
    else if (!composerVisible) zombieState = 'zero_bounds_hidden';
    else if (blockingOverlayDetected) zombieState = 'occluded_by_modal_or_challenge';
    else if (pointerBlocked) zombieState = 'inert_or_pointer_blocked';
    else if (!composerEditable) zombieState = 'locked_readonly';
  }

  const composerCheck: ComposerContractCheck = {
    present: Boolean(matchedComposer),
    visible: composerVisible,
    editable: composerEditable && !pointerBlocked,
    tagName: matchedComposer ? matchedComposer.tagName.toLowerCase() : null,
    role: matchedComposer ? sanitizeStructuralId(matchedComposer.getAttribute('role'), 20) : null,
    contentEditable: matchedComposer ? matchedComposer.getAttribute('contenteditable') : null,
    inForm: Boolean(matchedComposer?.closest('form')),
    ambiguousComposerCount: visibleMatchedComposers.size,
    hiddenTrapTextareaCount,
    blockingOverlayDetected,
    zombieState,
    descriptor: buildSafeStructuralDescriptor(matchedComposer),
  };

  // 3. Evaluate Control Insertion Point (#mcp-popover-container) & Structural Proximity (b)
  const popoverEl = doc.getElementById('mcp-popover-container');
  const popoverPresent = Boolean(popoverEl);
  const popoverConnected = Boolean(popoverEl?.isConnected);
  const popoverVisible = isElementVisible(popoverEl);

  const cachedAdapterPopover = ((activePlugin as any)?.mcpPopoverContainer ?? (activePlugin as any)?.popoverContainer) as Element | null | undefined;
  const staleAdapterPopoverRefDetected = Boolean(
    cachedAdapterPopover && (!cachedAdapterPopover.isConnected || (popoverEl && cachedAdapterPopover !== popoverEl)),
  );

  if (lastPopoverConnectedState && !popoverConnected) {
    popoverDetachCount++;
  }
  lastPopoverConnectedState = popoverConnected;

  const structuralDistanceToComposer = computeStructuralDomDistance(matchedComposer, popoverEl);
  const pixelDistanceToComposer = computePixelDistance(matchedComposer, popoverEl);
  const structurallyAdjacent =
    structuralDistanceToComposer !== null && structuralDistanceToComposer <= 8;
  const orphanedFromComposer =
    popoverPresent &&
    Boolean(matchedComposer) &&
    (!popoverConnected ||
      structuralDistanceToComposer === null ||
      structuralDistanceToComposer > 12);

  let insertionAnchorEl: Element | null = popoverEl?.parentElement ?? null;
  const insertionPrimaryMatched = popoverConnected;
  let insertionFallbackUsed: string | null = null;
  if (!insertionAnchorEl) {
    selectorSet.insertion.forEach((sel, idx) => {
      if (insertionAnchorEl) return;
      const found = safeQueryAll(doc, sel).find(isElementVisible);
      if (found) {
        insertionAnchorEl = found;
        if (idx > 0) insertionFallbackUsed = sel;
      }
    });
  }

  const emptyPopoverShellDetected = Boolean(popoverEl && popoverConnected && popoverEl.childElementCount === 0);
  const shellAdapterAttr = popoverEl && typeof popoverEl.getAttribute === 'function' ? popoverEl.getAttribute('data-adapter') : null;
  const popoverAdapterMismatch = Boolean(shellAdapterAttr && activeAdapterName && shellAdapterAttr !== activeAdapterName);
  const adapterHasPopoverLifecycle = ['ensurePopover', 'checkAndInjectPopover', 'injectMCPButtons', 'setupUIIntegration'].some(
    m => typeof (activePlugin as any)?.[m] === 'function',
  );
  const popoverExpected = !activePlugin || capabilities.includes('dom-manipulation') || adapterHasPopoverLifecycle;

  const insertionPointCheck: InsertionPointContractCheck = {
    popoverPresent,
    popoverConnected,
    popoverVisible,
    staleAdapterPopoverRefDetected,
    structuralDistanceToComposer,
    pixelDistanceToComposer,
    emptyPopoverShellDetected,
    popoverAdapterMismatch,
    popoverExpected,
    structurallyAdjacent,
    orphanedFromComposer,
    anchorDescriptor: buildSafeStructuralDescriptor(insertionAnchorEl),
  };

  // 4. Evaluate Action Buttons (Send / Stop / Voice / Attach) & Ambiguity (c)
  const composerScope =
    matchedComposer?.closest('form') ||
    matchedComposer?.parentElement?.parentElement?.parentElement ||
    doc;

  const matchedSendButtons = new Set<Element>();
  const visibleSendButtons = new Set<Element>();
  let primarySendButton: Element | null = null;
  let sendPrimaryMatched = false;
  let sendFallbackUsed: string | null = null;

  selectorSet.send.forEach((sel, idx) => {
    const scopedMatches = safeQueryAll(composerScope, sel);
    const matches = scopedMatches.length > 0 ? scopedMatches : safeQueryAll(doc, sel);
    for (const btn of matches) {
      if (btn.closest('#mcp-popover-container') || btn.closest('#mcp-sidebar-shadow-host')) continue;
      if (isStopLikeButton(btn) || isVoiceLikeButton(btn)) continue;
      matchedSendButtons.add(btn);
      if (isElementVisible(btn)) {
        visibleSendButtons.add(btn);
        if (!primarySendButton) {
          primarySendButton = btn;
          if (idx === 0) sendPrimaryMatched = true;
          else sendFallbackUsed = sel;
        }
      }
    }
  });

  if (!primarySendButton && matchedSendButtons.size > 0) {
    primarySendButton = Array.from(matchedSendButtons)[0] ?? null;
  }

  const matchedStopButtons = new Set<Element>();
  const visibleStopButtons = new Set<Element>();
  let primaryStopButton: Element | null = null;
  let stopPrimaryMatched = false;
  let stopFallbackUsed: string | null = null;

  selectorSet.stop.forEach((sel, idx) => {
    const scopedMatches = safeQueryAll(composerScope, sel);
    const matches = scopedMatches.length > 0 ? scopedMatches : safeQueryAll(doc, sel);
    for (const btn of matches) {
      if (btn.closest('#mcp-popover-container') || btn.closest('#mcp-sidebar-shadow-host')) continue;
      matchedStopButtons.add(btn);
      if (isElementVisible(btn)) {
        visibleStopButtons.add(btn);
        if (!primaryStopButton) {
          primaryStopButton = btn;
          if (idx === 0) stopPrimaryMatched = true;
          else stopFallbackUsed = sel;
        }
      }
    }
  });

  if (!primaryStopButton && composerScope !== doc) {
    const svgStopBtn = safeQueryAll(composerScope, 'button').find(
      btn => isElementVisible(btn) && isStopLikeButton(btn),
    );
    if (svgStopBtn) {
      primaryStopButton = svgStopBtn;
      visibleStopButtons.add(svgStopBtn);
      matchedStopButtons.add(svgStopBtn);
      stopFallbackUsed = 'form button:has(svg rect)';
    }
  }

  const voiceButton = safeQueryAll(composerScope, 'button, [role="button"]').find(
    btn => isElementVisible(btn) && isVoiceLikeButton(btn),
  );

  const sendStopSelectorCollision = Array.from(visibleSendButtons).some(btn =>
    visibleStopButtons.has(btn),
  );

  const attachButton = safeQueryAll(composerScope, 'button, [role="button"], input[type="file"]').find(
    el => (el.tagName === 'INPUT' && el.getAttribute('type') === 'file') || (isElementVisible(el) && isAttachLikeButton(el)),
  );

  const sendDisabled =
    primarySendButton && typeof (primarySendButton as any).getAttribute === 'function'
      ? Boolean(
          (primarySendButton as any).disabled === true ||
            (primarySendButton as any).getAttribute('disabled') !== null ||
            (primarySendButton as any).getAttribute('aria-disabled') === 'true',
        )
      : null;

  const sendVisible = isElementVisible(primarySendButton);
  const stopVisible = isElementVisible(primaryStopButton);
  const voiceVisible = Boolean(voiceButton);

  let actionButtonMode: ActionButtonMode = 'missing';
  if (stopVisible) {
    actionButtonMode = 'stop_streaming';
  } else if (sendVisible) {
    actionButtonMode = sendDisabled ? 'send_disabled' : 'send_ready';
  } else if (voiceVisible) {
    actionButtonMode = 'voice_or_alternate_idle';
  }

  const actionButtonsCheck: ActionButtonsContractCheck = {
    actionButtonMode,
    sendButtonResolved: Boolean(primarySendButton),
    sendButtonVisible: sendVisible,
    sendButtonDisabled: sendDisabled,
    sendButtonAmbiguousCount: visibleSendButtons.size,
    stopButtonResolved: Boolean(primaryStopButton),
    stopButtonVisible: stopVisible,
    voiceButtonVisible: voiceVisible,
    sendStopSelectorCollision,
    attachButtonResolved: Boolean(attachButton),
    sendDescriptor: buildSafeStructuralDescriptor(primarySendButton),
    stopDescriptor: buildSafeStructuralDescriptor(primaryStopButton),
  };

  // 5. Evaluate Selector Resolution & Drift (d)
  const composerDrifted = routeSupported && (!composerCheck.present || !composerCheck.visible);
  const insertionDrifted =
    composerCheck.visible &&
    popoverExpected &&
    (!popoverPresent ||
      !popoverConnected ||
      orphanedFromComposer ||
      staleAdapterPopoverRefDetected ||
      emptyPopoverShellDetected ||
      popoverAdapterMismatch);
  const actionButtonsDrifted =
    composerCheck.visible &&
    popoverExpected &&
    !actionButtonsCheck.sendButtonResolved &&
    !actionButtonsCheck.stopButtonVisible &&
    !actionButtonsCheck.voiceButtonVisible &&
    !actionButtonsCheck.attachButtonResolved;

  const selectorChecks: SelectorResolutionCheck[] = [
    {
      contractKey: 'composer',
      configuredSelectors: selectorSet.composer.slice(0, 6),
      matchedCount: allMatchedComposers.size,
      visibleMatchedCount: visibleMatchedComposers.size,
      ambiguous: visibleMatchedComposers.size > 1,
      drifted: composerDrifted,
      primarySelectorMatched: composerPrimaryMatched,
      fallbackSelectorUsed: composerFallbackUsed,
      matchedDescriptor: composerCheck.descriptor,
      notes: [
        ...(hiddenTrapTextareaCount > 0
          ? [`Ignorados ${hiddenTrapTextareaCount} <textarea> ocultos/trampa (ej. reCAPTCHA/aria-hidden).`]
          : []),
        ...(visibleMatchedComposers.size > 1
          ? [`Ambigüedad: ${visibleMatchedComposers.size} editores visibles simultáneamente.`]
          : []),
        ...(zombieState !== 'none' ? [`Estado anómalo del editor: ${zombieState}.`] : []),
      ],
    },
    {
      contractKey: 'insertion_point',
      configuredSelectors: selectorSet.insertion.slice(0, 5),
      matchedCount: popoverPresent ? 1 : insertionAnchorEl ? 1 : 0,
      visibleMatchedCount: popoverVisible ? 1 : 0,
      ambiguous: false,
      drifted: insertionDrifted,
      primarySelectorMatched: insertionPrimaryMatched,
      fallbackSelectorUsed: insertionFallbackUsed,
      matchedDescriptor: insertionPointCheck.anchorDescriptor,
      notes: [
        ...(orphanedFromComposer
          ? [`#mcp-popover-container está desacoplado o lejos del compositor (distancia DOM: ${structuralDistanceToComposer ?? 'N/A'}).`]
          : []),
        ...(staleAdapterPopoverRefDetected
          ? ['El adaptador mantiene una referencia mcpPopoverContainer obsoleta/desconectada tras re-hidratación SPA.']
          : []),
      ],
    },
    {
      contractKey: 'send_button',
      configuredSelectors: selectorSet.send.slice(0, 6),
      matchedCount: matchedSendButtons.size,
      visibleMatchedCount: visibleSendButtons.size,
      ambiguous: visibleSendButtons.size > 1,
      drifted: actionButtonsDrifted,
      primarySelectorMatched: sendPrimaryMatched,
      fallbackSelectorUsed: sendFallbackUsed,
      matchedDescriptor: actionButtonsCheck.sendDescriptor,
      notes: [
        ...(visibleSendButtons.size > 1
          ? [`Ambigüedad en selector Send: ${visibleSendButtons.size} botones coinciden.`]
          : []),
        ...(sendStopSelectorCollision
          ? ['Colisión detectada: el mismo botón coincide como Send y Stop.']
          : []),
      ],
    },
    {
      contractKey: 'stop_button',
      configuredSelectors: selectorSet.stop.slice(0, 5),
      matchedCount: matchedStopButtons.size,
      visibleMatchedCount: visibleStopButtons.size,
      ambiguous: visibleStopButtons.size > 1,
      drifted: false,
      primarySelectorMatched: stopPrimaryMatched,
      fallbackSelectorUsed: stopFallbackUsed,
      matchedDescriptor: actionButtonsCheck.stopDescriptor,
      notes: actionButtonsCheck.stopButtonVisible
        ? ['Botón Stop visible: generación en curso o estado retenido (nunca se pulsa automáticamente).']
        : [],
    },
  ];

  const driftedContracts = selectorChecks
    .filter(c => c.drifted)
    .map(c => c.contractKey);
  const driftDetected = driftedContracts.length > 0;

  const heuristicCandidates =
    driftDetected || !composerPrimaryMatched || visibleSendButtons.size === 0
      ? scanHeuristicDomCandidates(doc, matchedComposer)
      : [];

  // 6. Root Cause Inference, Scoring & Summaries
  let contractComplianceScore = 100;
  if (!composerCheck.present) contractComplianceScore -= routeSupported ? 45 : 0;
  else if (!composerCheck.visible) contractComplianceScore -= 35;
  else if (!composerCheck.editable) contractComplianceScore -= 15;

  if ((!popoverExpected || !routeSupported) && !popoverPresent) {
    // Adapters without a popover lifecycle (DefaultAdapter, ChatHub): absence is not a contract violation.
  } else if (!popoverPresent || !popoverConnected) contractComplianceScore -= 25;
  else if (!popoverVisible) contractComplianceScore -= 15;
  else if (orphanedFromComposer || staleAdapterPopoverRefDetected) contractComplianceScore -= 15;

  if (actionButtonsDrifted) contractComplianceScore -= 20;
  if (visibleSendButtons.size > 1 || sendStopSelectorCollision) contractComplianceScore -= 10;
  if (!activePlugin || activeAdapterStatus === 'error') contractComplianceScore -= 15;
  if (isFallbackDefaultAdapter) contractComplianceScore -= 10;
  contractComplianceScore = Math.max(0, Math.min(100, contractComplianceScore));

  let status: AdapterDiagnosticStatus = 'ok';
  if (!routeSupported && !composerCheck.present) {
    status = 'ok';
  } else if (!composerCheck.present || !composerCheck.visible) {
    status = 'error';
  } else if (
    driftDetected ||
    (popoverExpected && (!popoverConnected || !popoverVisible)) ||
    (popoverPresent && (emptyPopoverShellDetected || popoverAdapterMismatch)) ||
    zombieState !== 'none' ||
    staleAdapterPopoverRefDetected
  ) {
    status = 'warning';
  } else if (visibleSendButtons.size > 1 || sendStopSelectorCollision || isFallbackDefaultAdapter) {
    status = 'warning';
  }

  const candidateComposers = heuristicCandidates.filter(c => c.category === 'composer');
  const candidateButtons = heuristicCandidates.filter(
    c => c.category === 'send_button' || c.category === 'stop_button' || c.category === 'insertion_anchor',
  );

  let driftSummary = 'Sin deriva de selectores; contrato DOM verificado.';
  if (driftDetected) {
    const candidateHints = [
      ...candidateComposers.slice(0, 2).map(c => `editor candidato: ${c.suggestedSelector}`),
      ...candidateButtons.slice(0, 2).map(c => `control candidato: ${c.suggestedSelector}`),
    ];
    driftSummary =
      `Deriva en [${driftedContracts.join(', ')}]` +
      (candidateHints.length > 0
        ? ` · Candidatos estructurales detectados: ${candidateHints.join('; ')}`
        : ' · Sin candidatos estructurales visibles en el DOM actual.');
  } else if (composerFallbackUsed || sendFallbackUsed) {
    const fallbacks = [
      composerFallbackUsed ? `composer->${composerFallbackUsed}` : null,
      sendFallbackUsed ? `send->${sendFallbackUsed}` : null,
    ].filter(Boolean);
    driftSummary = `Contrato resuelto mediante selector secundario (${fallbacks.join(', ')}).`;
  }

  // Drift-prone by construction: drifted contracts whose configured selectors rely on hashed/generated class names.
  const driftedSelectorPool: string[] = [];
  if (driftedContracts.includes('composer')) driftedSelectorPool.push(...selectorSet.composer);
  if (driftedContracts.includes('insertion_point')) driftedSelectorPool.push(...selectorSet.insertion);
  if (driftedContracts.includes('send_button')) driftedSelectorPool.push(...selectorSet.send);
  if (driftedContracts.includes('stop_button')) driftedSelectorPool.push(...selectorSet.stop);
  const fragileDriftedSelectors = driftDetected ? findFragileSelectors(driftedSelectorPool) : [];
  if (fragileDriftedSelectors.length > 0) {
    driftSummary += ` · Selectores frágiles (clases CSS con hash que cambian en cada despliegue): ${fragileDriftedSelectors.slice(0, 3).join(' | ')}.`;
  }

  let rootCause: string | null = null;
  const recommendations: string[] = [];
  if (fragileDriftedSelectors.length > 0) {
    recommendations.push(
      'La deriva afecta a selectores basados en clases con hash: es esperable tras un despliegue de la plataforma. Priorizar selectores estables (role, data-testid, aria-label, id) en el adaptador.',
    );
  }

  if (!routeSupported && !composerCheck.present) {
    rootCause = `unsupported_route: ${activeAdapterName || 'el adaptador'} no soporta la ruta actual; la ausencia de compositor es esperada y no indica deriva de selectores.`;
    recommendations.push('Navegar a una ruta de conversación soportada por la plataforma (por ejemplo /c/<id> o /text/direct en Arena, /es/gpt en ChatX).');
  } else if (!composerCheck.present) {
    if (candidateComposers.length > 0) {
      rootCause = `El selector del adaptador (${activeAdapterName || 'sin adaptador'}) no coincidió, pero el escáner heurístico halló ${candidateComposers.length} candidato(s) estructural(es) (${candidateComposers[0]!.suggestedSelector}).` +
        (fragileDriftedSelectors.length > 0
          ? ` El selector configurado depende de clases CSS con hash (${fragileDriftedSelectors[0]!}), que cambian en cada despliegue: la deriva era previsible.`
          : '');
      recommendations.push(`Actualizar selector de compositor en ${activeAdapterName || profile?.family || 'adaptador'} a ${candidateComposers[0]!.suggestedSelector}.`);
    } else {
      rootCause = 'La página no expone ningún compositor editable (posible pantalla de login, Cloudflare challenge o hidratación SPA incompleta).';
      recommendations.push('Verificar que la sesión de la plataforma esté autenticada y en una ruta de conversación activa.');
    }
  } else if (zombieState === 'occluded_by_modal_or_challenge') {
    rootCause = 'Un diálogo modal o verificación anti-bot (Cloudflare/Turnstile) bloquea el compositor.';
    recommendations.push('Completar o cerrar el modal en la pestaña de la plataforma.');
  } else if (zombieState === 'locked_readonly' || zombieState === 'inert_or_pointer_blocked') {
    rootCause = actionButtonsCheck.stopButtonVisible
      ? 'El compositor está bloqueado temporalmente mientras la plataforma genera respuesta (botón Stop visible).'
      : `El compositor está en estado bloqueado (${zombieState}) sin generación activa.`;
    recommendations.push('Esperar fin de generación o despachar evento de entrada no destructivo si el turno ya concluyó.');
  } else if (insertionDrifted) {
    if (popoverAdapterMismatch) {
      rootCause = `popover_adapter_mismatch: #mcp-popover-container pertenece a otro adaptador (${shellAdapterAttr}) y ${activeAdapterName || 'el adaptador activo'} no puede re-montar el suyo porque ensurePopover() aborta si ya existe un contenedor con ese id (bloqueo por contenedor ajeno).`;
      recommendations.push('Ejecutar heal(): libera las referencias del adaptador activo y retira el contenedor ajeno para permitir un re-montaje limpio.');
    } else if (emptyPopoverShellDetected) {
      rootCause = `empty_popover_shell: #mcp-popover-container existe sin hijos; el render de React nunca se completó o fue destruido por la re-hidratación, y el guard de ensurePopover() de ${activeAdapterName || 'el adaptador'} evita crear otro contenedor (bloqueo por cascarón vacío).`;
      recommendations.push('Ejecutar heal(): espera brevemente al render asíncrono y, si el contenedor sigue vacío, lo retira y re-invoca la inyección del adaptador.');
    } else if (
      !popoverPresent &&
      /claude/i.test(activeAdapterName || '') &&
      safeQueryAll(doc, 'button[data-testid="chat-input-attach"]').length === 0
    ) {
      // Current DOM state wins over historical counters: without the attach anchor, re-mounting can never succeed.
      rootCause = `claude_attach_anchor_missing: ${activeAdapterName} monta #mcp-popover-container a partir de button[data-testid="chat-input-attach"] (su contenedor padre y el abuelo como fila de acciones), pero ese botón no existe en el DOM; el editor y el envío pueden estar sanos y aun así el popover nunca se monta.`;
      recommendations.push('Actualizar CLAUDE_ATTACH_SELECTOR en el adaptador de Claude: revisar si el botón de adjuntar cambió de data-testid o de posición dentro de la fila de acciones del compositor.');
    } else if (staleAdapterPopoverRefDetected || composerRemountCount > 0 || popoverDetachCount > 0) {
      rootCause = `El framework host re-hidrató el compositor (${composerRemountCount} re-montaje(s), ${popoverDetachCount} desconexión(es) del popover) dejando #mcp-popover-container desconectado o con referencia obsoleta en el adaptador.`;
      recommendations.push('Ejecutar heal() del adaptador para limpiar referencias huérfanas (popoverContainer/mcpPopoverContainer) y re-inyectar #mcp-popover-container.');
    } else {
      rootCause = 'El contenedor #mcp-popover-container no está inyectado o quedó huérfano lejos del compositor.';
      recommendations.push('Ejecutar heal() del adaptador para re-inyectar #mcp-popover-container; si persiste, revisar que el selector del punto de inserción del adaptador siga existiendo (por ejemplo, el botón de adjuntar en Claude).');
    }
  } else if (actionButtonsDrifted) {
    rootCause = `No se encontraron botones de acción (Send/Stop/Attach) con los selectores del adaptador cerca de ${composerCheck.descriptor || 'compositor'}.`;
    if (candidateButtons.length > 0) {
      recommendations.push(`Candidatos estructurales cercanos al compositor: ${candidateButtons.slice(0, 3).map(b => b.suggestedSelector).join(', ')}.`);
    }
  }

  const adapterLabel = activeAdapterName
    ? `${activeAdapterName}${activeAdapterVersion ? `@${activeAdapterVersion}` : ''} (${activeAdapterStatus})`
    : 'Sin adaptador activo';
  const composerLabel = composerCheck.present
    ? `Compositor ${composerCheck.descriptor || composerCheck.tagName} (${composerCheck.visible ? 'visible' : 'oculto'}${composerCheck.editable ? ', editable' : `, ${zombieState}`})`
    : 'Compositor no detectado';
  const popoverLabel = popoverConnected
    ? `Popover MCP ${popoverVisible ? 'visible' : 'oculto'} (dist DOM=${structuralDistanceToComposer ?? 'N/A'})`
    : 'Popover MCP no montado';
  const buttonsLabel = `Modo=${actionButtonMode} · Send=${actionButtonsCheck.sendButtonVisible ? (actionButtonsCheck.sendButtonDisabled ? 'disabled' : 'ready') : 'oculto'} · Stop=${actionButtonsCheck.stopButtonVisible ? 'activo' : 'oculto'}`;

  const summary = `${adapterLabel} · ${composerLabel} · ${popoverLabel} · ${buttonsLabel} · Cumplimiento=${contractComplianceScore}%`;

  const recurringDriftDetected =
    driftDetected &&
    diagnosticHistory.slice(-3).filter(h => h.driftDetected).length >= 2;

  const report: AdapterContractDiagnosticReport = {
    capturedAt: now,
    hostname,
    status,
    contractComplianceScore,
    confidenceScore: heuristicCandidates.length > 0 ? Math.max(75, heuristicCandidates[0]!.confidence) : 92,
    summary,
    driftDetected,
    driftedContracts,
    driftSummary,
    rootCause,
    recommendations,
    adapter: {
      registryAvailable: Boolean(registry),
      activeAdapterName,
      activeAdapterVersion,
      activeAdapterStatus,
      expectedPlatformFamily: profile?.family ?? 'generic',
      adapterHostnameMatched,
      isFallbackDefaultAdapter,
      capabilities,
      routeSupported,
    },
    composer: composerCheck,
    insertionPoint: insertionPointCheck,
    actionButtons: actionButtonsCheck,
    selectorChecks,
    heuristicCandidates,
    temporalCorrelation: {
      inspectionCount: diagnosticHistory.length + 1,
      composerRemountCount,
      popoverDetachCount,
      recurringDriftDetected,
    },
  };

  diagnosticHistory.push(report);
  if (diagnosticHistory.length > MAX_HISTORY_ENTRIES) {
    diagnosticHistory.splice(0, diagnosticHistory.length - MAX_HISTORY_ENTRIES);
  }

  return report;
}

/**
 * Safe, non-destructive self-healing for adapter contract anomalies:
 * - Re-activates the hostname-matched plugin if `window.pluginRegistry` has no active plugin or is on DefaultAdapter.
 * - Clears stale disconnected `mcpPopoverContainer` references on the adapter instance before re-injecting
 *   `#mcp-popover-container` after SPA composer re-hydration.
 * - Never clicks Stop and never mutates or clears user/assistant conversation text.
 */
export async function healActiveAdapterContract(
  options?: { reason?: string; doc?: Document } | Document,
): Promise<AdapterContractHealResult> {
  // Accept either `{ doc }` or a Document passed directly (useful for tests and iframes without a global document).
  const optionsAny: any = options;
  const healDoc: Document | undefined =
    optionsAny && typeof optionsAny.getElementById === 'function' ? optionsAny : optionsAny?.doc;
  const reportBefore = inspectActiveAdapterContract(healDoc);
  const actionsTaken: string[] = [];

  try {
    const registry = typeof window !== 'undefined' ? (window as any).pluginRegistry : null;
    const hostname = typeof window !== 'undefined' ? window.location?.hostname || '' : '';

    // 1. If no active adapter or fallback DefaultAdapter on a known host, trigger hostname activation
    if (
      registry &&
      (!reportBefore.adapter.activeAdapterName ||
        reportBefore.adapter.isFallbackDefaultAdapter ||
        reportBefore.adapter.activeAdapterStatus !== 'active') &&
      typeof registry.activatePluginForHostname === 'function' &&
      hostname
    ) {
      await Promise.resolve(registry.activatePluginForHostname(hostname));
      actionsTaken.push(`Reactivado adaptador de plataforma para ${hostname} en pluginRegistry`);
    }

    // 2. If #mcp-popover-container is missing, hidden, stale, or orphaned from the re-hydrated composer, re-mount it
    const activePlugin =
      registry && typeof registry.getActivePlugin === 'function' ? registry.getActivePlugin() : null;
    if (
      !reportBefore.insertionPoint.popoverConnected ||
      !reportBefore.insertionPoint.popoverVisible ||
      reportBefore.insertionPoint.orphanedFromComposer ||
      reportBefore.insertionPoint.staleAdapterPopoverRefDetected ||
      reportBefore.insertionPoint.emptyPopoverShellDetected ||
      reportBefore.insertionPoint.popoverAdapterMismatch
    ) {
      if (activePlugin && reportBefore.insertionPoint.popoverExpected && reportBefore.adapter.routeSupported) {
        // Clear stale references for BOTH adapter conventions:
        //  - popoverContainer/popoverRoot (Arena, ChatX, UseAI, Claude)
        //  - mcpPopoverContainer/mcpPopoverRoot (ChatGPT, Gemini, DeepSeek, ...)
        const refPairs: Array<[string, string]> = [
          ['popoverContainer', 'popoverRoot'],
          ['mcpPopoverContainer', 'mcpPopoverRoot'],
        ];
        const releaseAdapterRefs = (reason: string) => {
          for (const [containerKey, rootKey] of refPairs) {
            const root = (activePlugin as any)[rootKey];
            if (root && typeof root.unmount === 'function') {
              try {
                root.unmount();
              } catch {
                // Root may already be unmounted.
              }
            }
            if ((activePlugin as any)[rootKey] !== undefined) (activePlugin as any)[rootKey] = null;
            if ((activePlugin as any)[containerKey] !== undefined) (activePlugin as any)[containerKey] = null;
          }
          actionsTaken.push(`Liberadas referencias de popover en ${activePlugin.name} (${reason})`);
        };

        for (const [containerKey] of refPairs) {
          const ref = (activePlugin as any)[containerKey];
          if (ref && ref.isConnected === false) {
            releaseAdapterRefs(`${containerKey} desconectado`);
            break;
          }
        }

        // Empty-shell / foreign-adapter deadlock: ensurePopover() in Arena, ChatX, UseAI and Claude bails out
        // when ANY #mcp-popover-container exists, so an empty or foreign shell blocks re-mounting forever.
        const healLookupDoc: Document | undefined =
          healDoc ?? (typeof document !== 'undefined' ? document : undefined);
        const shell = healLookupDoc ? healLookupDoc.getElementById('mcp-popover-container') : null;
        if (shell && shell.isConnected) {
          const shellAdapter = shell.getAttribute('data-adapter');
          const adapterMismatch = Boolean(shellAdapter) && shellAdapter !== activePlugin.name;
          let emptyShell = shell.childElementCount === 0;
          if (emptyShell) {
            // Give React a moment: the popover renders asynchronously after the container is inserted.
            await new Promise(resolve => setTimeout(resolve, 400));
            emptyShell = shell.isConnected && shell.childElementCount === 0;
          }
          if (emptyShell || adapterMismatch) {
            releaseAdapterRefs(adapterMismatch ? `contenedor de otro adaptador (${shellAdapter})` : 'contenedor vacío');
            shell.remove();
            actionsTaken.push(
              adapterMismatch
                ? `Retirado #mcp-popover-container perteneciente a otro adaptador (${shellAdapter})`
                : 'Retirado #mcp-popover-container vacío que bloqueaba el re-montaje del popover',
            );
          }
        }

        const candidateMethods = [
          'ensurePopover',
          'checkAndInjectPopover',
          'injectMCPButtons',
          'setupUIIntegration',
        ] as const;
        for (const methodName of candidateMethods) {
          if (typeof (activePlugin as any)[methodName] === 'function') {
            await Promise.resolve((activePlugin as any)[methodName]());
            actionsTaken.push(`Re-sincronizado punto de inserción (#mcp-popover-container) vía ${activePlugin.name}.${methodName}()`);
            break;
          }
        }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('resize'));
      }
    }
  } catch (err) {
    actionsTaken.push(
      `Mitigación parcial de adaptador: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const reportAfter = inspectActiveAdapterContract(healDoc);
  return {
    healedAt: Date.now(),
    applied: actionsTaken.length > 0,
    actionsTaken,
    reportBefore,
    reportAfter,
  };
}

export function getAdapterContractHistory(): AdapterContractDiagnosticReport[] {
  return [...diagnosticHistory];
}

export function registerGlobalAdapterContractDiagnostics(): void {
  if (typeof window === 'undefined') return;
  (window as any).__openmcpAdapterDiagnostics = {
    inspect: inspectActiveAdapterContract,
    heal: healActiveAdapterContract,
    mitigate: healActiveAdapterContract,
    scanCandidates: scanHeuristicDomCandidates,
    getHistory: getAdapterContractHistory,
  };
}

// Auto-register on module evaluation in browser/content-script environments
registerGlobalAdapterContractDiagnostics();
