// WebSessionConversationSnapshot.ts
// Reads the FULL visible conversation from a web AI platform page via CDP.
// This captures what the user sees in the browser — including conversations
// that happened OUTSIDE the workspace (direct browser usage).

// @ts-ignore — ws types are not installed in this project
import { WebSocket } from 'ws'
import { getWebPlatformById } from '../../utils/webPlatforms.js'
import {
  ARENA_CONVERSATION_EXTRACTOR,
  SIDEBAR_CONVERSATIONS_EXTRACTOR,
  extractConversationViaCdpDom,
} from './ArenaConversationExtractor.js'
import { CLAUDE_CONVERSATION_EXTRACTOR } from './ClaudeConversationExtractor.js'
import { isCaptureCut } from './WebSessionCaptureLimits.js'

export interface ConversationMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface DiscoveredWebConversation {
  conversationId: string
  conversationUrl: string
  title: string
  active?: boolean
}

/** A single browser tab's conversation data */
export interface TabConversation {
  tabUrl: string
  tabTitle: string
  messages: ConversationMessage[]
  discoveredConversations?: DiscoveredWebConversation[]
}

export interface ConversationSnapshot {
  sourceId: string
  platformId: string
  /** Primary tab URL (tab with most messages, for backward compat) */
  conversationUrl: string
  /** Primary tab messages (backward compat) */
  messages: ConversationMessage[]
  capturedAt: string
  /** Primary tab title (backward compat) */
  pageTitle: string
  truncated: boolean
  /** All platform tabs found in the browser (undefined on legacy persisted snapshots) */
  tabs?: TabConversation[]
  /** Conversations discovered in the browser sidebar/history list */
  discoveredConversations?: DiscoveredWebConversation[]
}

export interface SnapshotConversationMatch {
  conversationId: string
  snapshot: ConversationSnapshot
  tab: TabConversation
}

export function resolveSnapshotConversation(
  snapshots: readonly ConversationSnapshot[],
  platformId: string,
  resolveConversationId: (platformId: string, pageUrl: string) => string,
  requestedConversationId?: string,
): { match?: SnapshotConversationMatch; ambiguous: boolean } {
  const candidates: SnapshotConversationMatch[] = []
  for (const snapshot of snapshots) {
    const tabs = snapshot.tabs?.length
      ? snapshot.tabs
      : [{
        tabUrl: snapshot.conversationUrl,
        tabTitle: snapshot.pageTitle,
        messages: snapshot.messages,
      }]
    for (const tab of tabs) {
      try {
        const conversationId = resolveConversationId(snapshot.platformId || platformId, tab.tabUrl)
        if (!requestedConversationId || conversationId === requestedConversationId) {
          candidates.push({ conversationId, snapshot, tab })
        }
      } catch {
        continue
      }
    }
  }
  const identity = (candidate: SnapshotConversationMatch) =>
    candidate.conversationId === 'main' || candidate.conversationId === 'new'
      ? `${candidate.conversationId}\0${candidate.tab.tabUrl}`
      : candidate.conversationId
  const identities = new Set(candidates.map(identity))
  if (identities.size > 1) return { ambiguous: true }
  const match = candidates.sort((a, b) =>
    a.snapshot.capturedAt.localeCompare(b.snapshot.capturedAt) ||
    a.tab.messages.length - b.tab.messages.length,
  ).at(-1)
  return { ...(match ? { match } : {}), ambiguous: false }
}

// JS expressions to extract ALL visible conversation messages from each platform.
// Returns JSON array of {role, text} objects.
export const USEAI_CONVERSATION_EXTRACTOR = `(function() {
  var root = document.querySelector('main') || document.body;
  if (!root) return JSON.stringify([]);
  var candidates = root.querySelectorAll([
    '[data-message-role="user"]',
    '[data-message-role="assistant"]',
    '[data-role="user"]',
    '[data-role="assistant"]',
    '[data-testid*="user-message"]',
    '[data-testid*="assistant-message"]',
    '[data-testid*="model-response"]',
    '[class*="user-message"]',
    '[class*="assistant-message"]',
    '[class*="userMessage"]',
    '[class*="assistantMessage"]'
  ].join(', '));
  var messages = [];
  for (var node of candidates) {
    var roleValue = [
      node.getAttribute('data-message-role'),
      node.getAttribute('data-role'),
      node.getAttribute('data-testid'),
      typeof node.className === 'string' ? node.className : ''
    ].filter(Boolean).join(' ').toLowerCase();
    var role = /(^|[\\s_-])(user|human)(message)?([\\s_-]|$)/.test(roleValue)
      ? 'user'
      : /assistant|model-response/.test(roleValue)
        ? 'assistant'
        : null;
    if (!role) continue;
    var text = (node.innerText || '').trim();
    if (!text) continue;
    var previous = messages[messages.length - 1];
    if (previous && previous.role === role && previous.text === text) continue;
    messages.push({ role: role, text: text.slice(0, 3000) });
  }
  return JSON.stringify(messages.slice(-30));
})()`

const CONVERSATION_EXTRACTORS: Record<string, string> = {
  chatgpt: `(function() {
    var messages = [];
    // Find all conversation turns
    var turns = document.querySelectorAll('[data-testid^="conversation-turn-"]');
    if (turns.length > 0) {
      for (var t of turns) {
        var isAssistant = t.querySelector('[data-message-author-role="assistant"], [data-message-role="assistant"]');
        var isUser = t.querySelector('[data-message-author-role="user"], [data-message-role="user"]');
        var role = isAssistant ? 'assistant' : isUser ? 'user' : null;
        if (!role) continue;
        var md = t.querySelector('[data-markdown-text-style="assistant-message"], .markdown, .prose');
        var text = (md || t).innerText || '';
        text = text.replace(/^ChatGPT(\\s+Plus)?\\s+/i, '').trim();
        if (text) messages.push({role: role, text: text.slice(0, 3000)});
      }
    }
    // Fallback: try role-based selectors
    if (messages.length === 0) {
      var all = document.querySelectorAll('[data-message-role], [data-message-author-role]');
      for (var m of all) {
        var r = m.getAttribute('data-message-author-role') || m.getAttribute('data-message-role');
        if (r !== 'user' && r !== 'assistant') continue;
        var content = m.querySelector('.markdown, .prose');
        var txt = (content || m).innerText || '';
        if (txt.trim()) messages.push({role: r, text: txt.trim().slice(0, 3000)});
      }
    }
    return JSON.stringify(messages.slice(-30));
  })()`,

  claude: CLAUDE_CONVERSATION_EXTRACTOR,

  useai: USEAI_CONVERSATION_EXTRACTOR,

  arena: ARENA_CONVERSATION_EXTRACTOR,

  zai: `(function() {
    var messages = [];
    var all = document.querySelectorAll('[class*="message"], [class*="Message"]');
    for (var m of all) {
      var isUser = m.classList.contains('user-message') || m.querySelector('.user-content');
      var isAssistant = m.classList.contains('assistant-message') || m.querySelector('.assistant-content, .model-response');
      var role = isAssistant ? 'assistant' : isUser ? 'user' : null;
      if (!role) continue;
      var text = m.innerText || '';
      if (text.trim()) messages.push({role: role, text: text.trim().slice(0, 3000)});
    }
    return JSON.stringify(messages.slice(-30));
  })()`,

  chatx: `(function() {
    var messages = [];
    var all = document.querySelectorAll('[class*="message"], [class*="chat-item"]');
    for (var m of all) {
      var isUser = m.classList.contains('user') || m.querySelector('[class*="user"]');
      var isAssistant = m.classList.contains('assistant') || m.querySelector('[class*="assistant"], [class*="model"]');
      var role = isAssistant ? 'assistant' : isUser ? 'user' : null;
      if (!role) continue;
      var text = m.innerText || '';
      if (text.trim()) messages.push({role: role, text: text.trim().slice(0, 3000)});
    }
    return JSON.stringify(messages.slice(-30));
  })()`,
}

/**
 * Extract conversation from a single CDP target (browser tab).
 * Returns the tab's URL, title, and visible conversation messages.
 */
async function extractFromSingleTab(
  wsUrl: string,
  platformId: string,
  options?: {
    browserWsUrl?: string
    targetId?: string
    fallbackUrl?: string
    fallbackTitle?: string
  },
): Promise<TabConversation> {
  const connectUrl = options?.browserWsUrl && options?.targetId ? options.browserWsUrl : wsUrl
  const ws: WebSocket = new WebSocket(connectUrl)
  let attachedSessionId: string | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('CDP connection timed out')), 5000)
      ws.once('open', () => { clearTimeout(timeout); resolve() })
      ws.once('error', (error: Error) => { clearTimeout(timeout); reject(error) })
    })

    let nextId = 1
    const pending = new Map<number, {
      resolve: (value: any) => void
      reject: (error: Error) => void
    }>()

    ws.on('message', (raw: Buffer) => {
      try {
        const msg = JSON.parse(raw.toString())
        if (msg.id && pending.has(msg.id)) {
          const req = pending.get(msg.id)!
          pending.delete(msg.id)
          if (msg.error) req.reject(new Error(JSON.stringify(msg.error)))
          else req.resolve(msg.result)
        }
      } catch { /* ignore */ }
    })

    const sendCdp = (method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 8000): Promise<any> => {
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }))
        const timeout = setTimeout(() => {
          if (!pending.has(id)) return
          pending.delete(id)
          reject(new Error(`CDP ${method} timed out`))
        }, timeoutMs)
        const originalResolve = pending.get(id)!.resolve
        pending.get(id)!.resolve = value => { clearTimeout(timeout); originalResolve(value) }
        const originalReject = pending.get(id)!.reject
        pending.get(id)!.reject = error => { clearTimeout(timeout); originalReject(error) }
      })
    }

    let domAwake = true
    if (options?.browserWsUrl && options?.targetId && connectUrl === options.browserWsUrl) {
      const attachRes = await sendCdp('Target.attachToTarget', { targetId: options.targetId, flatten: true }, undefined, 4000)
      if (typeof attachRes?.sessionId === 'string' && attachRes.sessionId) {
        attachedSessionId = attachRes.sessionId
      }
      // Wake Blink renderer scheduling on occluded/minimized windows (visibilityState === 'hidden')
      try {
        await sendCdp('DOM.getDocument', { depth: 1 }, attachedSessionId, 800)
      } catch {
        domAwake = false
      }
    }

    const evaluate = (expression: string, timeoutMs = 2500): Promise<any> =>
      sendCdp('Runtime.evaluate', { expression, returnByValue: true }, attachedSessionId, timeoutMs)

    // Get page title & URL (use /json/list values when provided to avoid extra V8 round-trips)
    let tabTitle = options?.fallbackTitle || ''
    if (!tabTitle) {
      const titleResult = await evaluate('document.title', 1500)
      tabTitle = typeof titleResult?.result?.value === 'string' ? titleResult.result.value : ''
    }

    let tabUrl = options?.fallbackUrl || ''
    if (!tabUrl) {
      const urlResult = await evaluate('location.href', 1500)
      tabUrl = typeof urlResult?.result?.value === 'string' ? urlResult.result.value : ''
    }

    // Extract conversation messages & sidebar links
    const extractor = CONVERSATION_EXTRACTORS[platformId]
    if (!extractor) throw new Error(`No hay un extractor de conversación implementado para ${platformId}.`)
    const messages: ConversationMessage[] = []
    const discoveredConversations: DiscoveredWebConversation[] = []

    let v8TimedOut = false
    try {
      const messagesResult = await evaluate(extractor, domAwake ? 2000 : 1400)
      if (typeof messagesResult?.result?.value === 'string') {
        const parsed = JSON.parse(messagesResult.result.value) as Array<{
          role?: unknown
          text?: unknown
        }>
        for (const msg of parsed) {
          if ((msg.role === 'user' || msg.role === 'assistant') && typeof msg.text === 'string') {
            messages.push({ role: msg.role, text: msg.text })
          }
        }
      }
    } catch {
      v8TimedOut = true
    }

    // Extract sidebar/history conversation links when available (skip V8 call if V8 already timed out)
    if (!v8TimedOut) {
      try {
        const sidebarResult = await evaluate(SIDEBAR_CONVERSATIONS_EXTRACTOR, 1200)
        if (typeof sidebarResult?.result?.value === 'string') {
          const parsedSidebar = JSON.parse(sidebarResult.result.value) as Array<{
            conversationId?: unknown
            conversationUrl?: unknown
            title?: unknown
            active?: unknown
          }>
          for (const item of parsedSidebar) {
            if (typeof item.conversationId === 'string' && item.conversationId.trim() && typeof item.conversationUrl === 'string') {
              discoveredConversations.push({
                conversationId: item.conversationId.trim(),
                conversationUrl: item.conversationUrl.trim(),
                title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : item.conversationId.trim(),
                active: item.active === true,
              })
            }
          }
        }
      } catch { /* non-fatal */ }
    }

    // Native Blink C++ DOM fallback when DOM agent is responsive but V8 expression returned empty
    if (messages.length === 0 && domAwake) {
      try {
        const domFallback = await extractConversationViaCdpDom(sendCdp, attachedSessionId, tabUrl)
        if (messages.length === 0 && domFallback.messages.length > 0) {
          messages.push(...domFallback.messages)
        }
        if (discoveredConversations.length === 0 && domFallback.discoveredConversations.length > 0) {
          discoveredConversations.push(...domFallback.discoveredConversations)
        }
      } catch { /* non-fatal */ }
    }

    // Arena (and some SPA states) uses a generic document.title; prefer active sidebar title or first user prompt
    const isGenericTitle = !tabTitle.trim() || /^(\(\d+\)\s*)?Arena\s*\|\s*Benchmark/i.test(tabTitle.trim())
    if (isGenericTitle) {
      const matchedSidebar = discoveredConversations.find(item =>
        item.active || (tabUrl && tabUrl.includes(item.conversationId))
      )
      if (matchedSidebar?.title) {
        tabTitle = matchedSidebar.title
      } else {
        const firstUserMsg = messages.find(m => m.role === 'user' && m.text.trim())
        if (firstUserMsg) {
          tabTitle = firstUserMsg.text.trim().replace(/\s+/g, ' ').slice(0, 80)
        }
      }
    }

    return {
      tabUrl,
      tabTitle,
      messages,
      ...(discoveredConversations.length ? { discoveredConversations } : {}),
    }
  } finally {
    if (attachedSessionId) {
      try {
        ws.send(JSON.stringify({
          id: 999999,
          method: 'Target.detachFromTarget',
          params: { sessionId: attachedSessionId },
        }))
      } catch { /* ignore */ }
    }
    ws.close()
  }
}

/**
 * Connect to a Chrome debug port and capture conversations from ALL open
 * platform tabs. This reads whatever is visible in each tab — including
 * conversations that happened OUTSIDE the workspace (direct browser usage).
 *
 * Multi-tab: if the user has 3 Claude conversations open, all 3 are captured.
 * Error-tolerant: if one tab fails, the others still return.
 */
export async function captureWebConversationSnapshot(
  debugPort: number,
  platformId: string,
  sourceId: string,
): Promise<ConversationSnapshot> {
  const platform = getWebPlatformById(platformId)
  if (!platform) throw new Error(`Unknown platform: ${platformId}`)
  if (!CONVERSATION_EXTRACTORS[platformId]) {
    throw new Error(`No hay un extractor de conversación implementado para ${platformId}.`)
  }

  // Discover ALL open tabs and optional browser-level WebSocket URL for multiplexed Target.attachToTarget
  const [response, browserWsUrl] = await Promise.all([
    fetch(`http://127.0.0.1:${debugPort}/json/list`, {
      signal: AbortSignal.timeout(4000),
    }),
    fetch(`http://127.0.0.1:${debugPort}/json/version`, {
      signal: AbortSignal.timeout(1500),
    })
      .then(async r => r.ok ? ((await r.json() as { webSocketDebuggerUrl?: unknown })?.webSocketDebuggerUrl) : undefined)
      .then(url => typeof url === 'string' && url ? url : undefined)
      .catch(() => undefined),
  ])
  if (!response.ok) throw new Error(`Cannot inspect Chrome on port ${debugPort}: HTTP ${response.status}`)

  const targets = await response.json() as Array<{
    id?: unknown
    type?: unknown
    url?: unknown
    title?: unknown
    webSocketDebuggerUrl?: unknown
  }>
  const platformHost = new URL(platform.url).hostname

  // Filter ALL pages matching the platform (not just the first one)
  const matchingPages = targets.filter(target => {
    if (target.type !== 'page' || typeof target.url !== 'string') return false
    try {
      const hostname = new URL(target.url).hostname
      return hostname === platformHost || hostname.endsWith(`.${platformHost}`) ||
        (platformId === 'chatgpt' && (
          hostname === 'chatgpt.com' || hostname.endsWith('.chatgpt.com') ||
          hostname === 'chat.openai.com' || hostname.endsWith('.openai.com')
        ))
    } catch { return false }
  })

  if (!matchingPages.length) {
    throw new Error(`No ${platformId} page found on Chrome port ${debugPort}.`)
  }

  // Extract conversation from EACH matching tab (in parallel, error-tolerant)
  const tabResults = await Promise.allSettled(
    matchingPages
      .filter(page => typeof page.webSocketDebuggerUrl === 'string' || (browserWsUrl && typeof page.id === 'string'))
      .map(async page => {
        const wsUrl = typeof page.webSocketDebuggerUrl === 'string' ? page.webSocketDebuggerUrl : (browserWsUrl || '')
        const targetId = typeof page.id === 'string' ? page.id : undefined
        const fallbackUrl = typeof page.url === 'string' ? page.url : undefined
        const fallbackTitle = typeof page.title === 'string' ? page.title : undefined
        if (browserWsUrl && targetId) {
          try {
            return await extractFromSingleTab(wsUrl, platformId, {
              browserWsUrl,
              targetId,
              fallbackUrl,
              fallbackTitle,
            })
          } catch {
            if (typeof page.webSocketDebuggerUrl === 'string') {
              return extractFromSingleTab(page.webSocketDebuggerUrl, platformId, { fallbackUrl, fallbackTitle })
            }
          }
        }
        return extractFromSingleTab(wsUrl, platformId, { fallbackUrl, fallbackTitle })
      })
  )

  const tabs: TabConversation[] = []
  for (const result of tabResults) {
    if (result.status === 'fulfilled' && result.value) {
      tabs.push(result.value)
    }
  }

  if (!tabs.length) {
    throw new Error(`Found ${matchingPages.length} ${platformId} tab(s) but could not extract from any.`)
  }

  // Primary tab = the one with the most messages (or first one if tied)
  const primaryTab = tabs.reduce((best, tab) =>
    tab.messages.length > best.messages.length ? tab : best,
    tabs[0]!,
  )

  // Merge discovered sidebar conversations across all tabs (dedup by conversationId)
  const discoveredById = new Map<string, DiscoveredWebConversation>()
  for (const tab of tabs) {
    for (const item of tab.discoveredConversations || []) {
      const prev = discoveredById.get(item.conversationId)
      if (!prev || item.active) {
        discoveredById.set(item.conversationId, {
          ...prev,
          ...item,
          title: item.title || prev?.title || item.conversationId,
          active: Boolean(item.active || prev?.active),
        })
      }
    }
  }
  const discoveredConversations = Array.from(discoveredById.values())

  return {
    sourceId,
    platformId,
    conversationUrl: primaryTab.tabUrl,
    messages: primaryTab.messages,
    capturedAt: new Date().toISOString(),
    pageTitle: primaryTab.tabTitle,
    truncated: isCaptureCut(primaryTab.messages),
    tabs,
    ...(discoveredConversations.length ? { discoveredConversations } : {}),
  }
}
