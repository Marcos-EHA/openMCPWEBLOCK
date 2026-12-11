// ArenaConversationExtractor.ts
// Read-only DOM extractors for arena.ai and sidebar conversation discovery.
//
// Arena renders its transcript as an <ol data-perf-target="transcript"> with
// flex-col-reverse, so DOM order is inverted: children[0] is a zero-height
// spacer, children[1] is the NEWEST turn and the last child is the OLDEST one.
// Reversing the child list yields chronological order.
//
// The document title on arena.ai is always generic
// ("Arena | Benchmark & Compare the Best AI Models"), so the real conversation
// identity comes from the sidebar history list: <li data-perf-target="sidebar_session">.
export const ARENA_CONVERSATION_EXTRACTOR = `(function() {
  var NL = String.fromCharCode(10);
  var BLOCK_TAGS = { P:1, DIV:1, LI:1, PRE:1, UL:1, OL:1, BLOCKQUOTE:1, H1:1, H2:1, H3:1, H4:1, H5:1, H6:1, TR:1, HR:1, TABLE:1, ARTICLE:1, SECTION:1 };
  function clean(value) {
    var text = String(value == null ? '' : value);
    return text.split(String.fromCharCode(160)).join(' ').replace(/\\n{3,}/g, NL + NL).trim();
  }
  function readNodeText(node) {
    if (!node) return '';
    if (!node.childNodes || typeof node.childNodes.length !== 'number') {
      return clean(node.innerText != null ? node.innerText : node.textContent);
    }
    var out = [];
    function walk(n) {
      if (!n) return;
      if (n.nodeType === 3) {
        out.push(n.nodeValue || '');
        return;
      }
      if (n.nodeType !== 1) return;
      var tag = String(n.tagName || '').toUpperCase();
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'SVG' || tag === 'BUTTON') return;
      if (tag === 'BR') { out.push(NL); return; }
      var isBlock = BLOCK_TAGS[tag] === 1;
      if (isBlock && out.length > 0 && out[out.length - 1] !== NL) out.push(NL);
      var kids = n.childNodes;
      for (var k = 0; k < kids.length; k++) walk(kids[k]);
      if (isBlock && out.length > 0 && out[out.length - 1] !== NL) out.push(NL);
    }
    walk(node);
    return clean(out.join(''));
  }
  var messages = [];
  var transcript = document.querySelector('ol[data-perf-target="transcript"]');
  if (transcript) {
    var turns = Array.prototype.slice.call(transcript.children, 0, 40);
    turns.reverse();
    for (var i = 0; i < turns.length; i++) {
      var turn = turns[i];
      if (!turn || turn.nodeType !== 1) continue;
      var className = String(turn.className || '');
      var userBubble = turn.querySelector('.bg-surface-raised');
      var isUserTurn = !!userBubble || className.indexOf('justify-end') !== -1;
      if (isUserTurn) {
        var userBody = (userBubble && userBubble.querySelector('.prose')) || turn.querySelector('.prose') || userBubble || turn;
        var userText = readNodeText(userBody);
        if (userText) messages.push({ role: 'user', text: userText.slice(0, 3000) });
        continue;
      }
      var assistantCards = turn.querySelectorAll('.bg-surface-primary');
      if (assistantCards.length > 0) {
        var cardTexts = [];
        for (var c = 0; c < assistantCards.length; c++) {
          var card = assistantCards[c];
          var prose = card.querySelector('.prose');
          if (!prose) continue;
          var bodyText = readNodeText(prose);
          if (!bodyText) continue;
          var modelSpan = card.querySelector('span.truncate, [class*="text-text-secondary"] span');
          var modelName = modelSpan ? readNodeText(modelSpan) : '';
          if (assistantCards.length > 1 && modelName && bodyText.indexOf(modelName) !== 0) {
            cardTexts.push('[' + modelName + '] ' + bodyText);
          } else {
            cardTexts.push(bodyText);
          }
        }
        if (cardTexts.length > 0) {
          var sep = NL + NL + '---' + NL + NL;
          messages.push({ role: 'assistant', text: cardTexts.join(sep).slice(0, 3000) });
          continue;
        }
      }
      var fallbackProse = turn.querySelector('.prose');
      if (fallbackProse) {
        var proseText = readNodeText(fallbackProse);
        if (proseText) messages.push({ role: 'assistant', text: proseText.slice(0, 3000) });
      }
    }
  }
  if (messages.length === 0) {
    var fallback = document.querySelectorAll('[data-message-author-role], [data-testid="user-message"], [data-testid="assistant-message"]');
    for (var j = 0; j < fallback.length; j++) {
      var node = fallback[j];
      var roleAttr = node.getAttribute('data-message-author-role');
      var testId = node.getAttribute('data-testid');
      var fallbackRole = roleAttr === 'user' || testId === 'user-message'
        ? 'user'
        : (roleAttr === 'assistant' || testId === 'assistant-message' ? 'assistant' : null);
      if (!fallbackRole) continue;
      var fallbackText = clean(node.innerText);
      if (fallbackText) messages.push({ role: fallbackRole, text: fallbackText.slice(0, 3000) });
    }
  }
  return JSON.stringify(messages.slice(-30));
})()`

// Sidebar/history discovery across web AI platforms (Arena, Claude, ChatGPT, etc.).
// Links inside the transcript, main message area, or prose blocks are excluded
// so URLs mentioned inside chat messages are never mistaken for sidebar items.
export const SIDEBAR_CONVERSATIONS_EXTRACTOR = `(function() {
  var EXCLUDE = '[data-perf-target="transcript"], .prose, article, .markdown, .standard-markdown, .progressive-markdown, [data-testid="user-message"], [data-testid="assistant-message"], [data-message-author-role], [contenteditable="true"]';
  var found = [];
  var seen = {};
  var nodes = document.querySelectorAll('li[data-perf-target="sidebar_session"] a[href], a[data-sidebar="menu-button"][href], nav a[href], aside a[href], [data-sidebar] a[href]');
  for (var i = 0; i < nodes.length; i++) {
    var link = nodes[i];
    var href = String(link.getAttribute('href') || '');
    var match = href.match(/\\/(?:c|chat|s)\\/([0-9a-zA-Z_-]{8,})/);
    if (!match) continue;
    if (link.closest && link.closest(EXCLUDE)) continue;
    var id = match[1];
    if (seen[id]) continue;
    seen[id] = true;
    var item = (link.closest && link.closest('li')) || link;
    var labelSpan = link.querySelector ? link.querySelector('span[dir="auto"], span.truncate, [class*="truncate"]') : null;
    var rawSpanText = labelSpan ? (labelSpan.textContent != null ? labelSpan.textContent : labelSpan.innerText) : '';
    var rawLinkText = link.textContent != null ? link.textContent : link.innerText;
    var rawItemText = item.textContent != null ? item.textContent : item.innerText;
    var title = String(rawSpanText || rawLinkText || rawItemText || link.getAttribute('title') || '');
    title = title.split(String.fromCharCode(10)).join(' ');
    title = title.split(String.fromCharCode(13)).join(' ');
    title = title.split(String.fromCharCode(160)).join(' ').replace(/\\s+Chat completed$/i, '').trim();
    var activeAttr = String(link.getAttribute('data-active') || item.getAttribute('data-active') || link.getAttribute('aria-current') || '');
    var isCurrentPath = false;
    try {
      var resolvedUrl = new URL(href, location.origin);
      isCurrentPath = resolvedUrl.pathname === location.pathname;
    } catch (e) {}
    found.push({
      conversationId: id,
      conversationUrl: href.indexOf('http') === 0 ? href : (location.origin + (href.indexOf('/') === 0 ? href : '/' + href)),
      title: title.slice(0, 200),
      active: activeAttr === 'true' || activeAttr === 'page' || isCurrentPath
    });
  }
  return JSON.stringify(found.slice(0, 80));
})()`

export interface CdpDomExtractedConversation {
  messages: Array<{ role: 'user' | 'assistant'; text: string }>
  discoveredConversations: Array<{
    conversationId: string
    conversationUrl: string
    title: string
    active: boolean
  }>
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

export function stripHtmlToReadableText(html: string): string {
  if (!html) return ''
  const withoutIgnored = html
    .replace(/<(script|style|svg|button)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|pre|ul|ol|blockquote|h[1-6]|tr|hr|table|article|section)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  return decodeHtmlEntities(withoutIgnored)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Native Blink C++ DOM fallback via CDP DOM.getDocument / DOM.querySelectorAll / DOM.getOuterHTML.
 * Works in ~75 ms even when V8 is throttled or blocked on a 19+ MB / 750+ turn page.
 */
export async function extractConversationViaCdpDom(
  sendCdp: (method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number) => Promise<any>,
  sessionId: string | undefined,
  tabUrl: string,
): Promise<CdpDomExtractedConversation> {
  const messages: Array<{ role: 'user' | 'assistant'; text: string }> = []
  const discoveredConversations: Array<{
    conversationId: string
    conversationUrl: string
    title: string
    active: boolean
  }> = []

  const docRes = await sendCdp('DOM.getDocument', { depth: 1 }, sessionId, 3000)
  const rootNodeId = docRes?.root?.nodeId
  if (typeof rootNodeId !== 'number') {
    return { messages, discoveredConversations }
  }

  let origin = 'https://arena.ai'
  let currentPathname = ''
  try {
    const parsedUrl = new URL(tabUrl)
    origin = parsedUrl.origin
    currentPathname = parsedUrl.pathname
  } catch { /* ignore */ }

  // 1. Sidebar conversations
  try {
    const linksRes = await sendCdp(
      'DOM.querySelectorAll',
      {
        nodeId: rootNodeId,
        selector: 'li[data-perf-target="sidebar_session"] a[href], a[data-sidebar="menu-button"][href], nav a[href], aside a[href]',
      },
      sessionId,
      3000,
    )
    const linkNodeIds: number[] = Array.isArray(linksRes?.nodeIds) ? linksRes.nodeIds.slice(0, 80) : []
    const seenIds = new Set<string>()
    for (const nodeId of linkNodeIds) {
      const htmlRes = await sendCdp('DOM.getOuterHTML', { nodeId }, sessionId, 1500)
      const outerHTML = typeof htmlRes?.outerHTML === 'string' ? htmlRes.outerHTML : ''
      if (!outerHTML) continue
      const hrefMatch = outerHTML.match(/\bhref="([^"]+)"/i)
      const href = hrefMatch?.[1] || ''
      const idMatch = href.match(/\/(?:c|chat|s)\/([0-9a-zA-Z_-]{8,})/)
      if (!idMatch) continue
      const conversationId = idMatch[1]
      if (seenIds.has(conversationId)) continue
      seenIds.add(conversationId)

      const spanMatch = outerHTML.match(/<span[^>]*dir="auto"[^>]*>([\s\S]*?)<\/span>/i)
        || outerHTML.match(/<span[^>]*class="[^"]*truncate[^"]*"[^>]*>([\s\S]*?)<\/span>/i)
      const rawTitle = stripHtmlToReadableText(spanMatch ? spanMatch[1] : outerHTML)
        .replace(/\s+/g, ' ')
        .replace(/\s+Chat completed$/i, '')
        .trim()
      const conversationUrl = href.startsWith('http')
        ? href
        : `${origin}${href.startsWith('/') ? href : `/${href}`}`
      const isActive = /\b(?:data-active="true"|aria-current="page")/i.test(outerHTML)
        || (Boolean(currentPathname) && conversationUrl.endsWith(currentPathname))
      discoveredConversations.push({
        conversationId,
        conversationUrl,
        title: (rawTitle || conversationId).slice(0, 200),
        active: isActive,
      })
    }
  } catch { /* non-fatal */ }

  // 2. Recent transcript turns (Arena flex-col-reverse: first children are newest)
  try {
    const turnsRes = await sendCdp(
      'DOM.querySelectorAll',
      {
        nodeId: rootNodeId,
        selector: 'ol[data-perf-target="transcript"] > *',
      },
      sessionId,
      3000,
    )
    const allTurnIds: number[] = Array.isArray(turnsRes?.nodeIds) ? turnsRes.nodeIds : []
    const recentTurnIds = allTurnIds.slice(0, 32).reverse()
    for (const turnNodeId of recentTurnIds) {
      const userRes = await sendCdp(
        'DOM.querySelectorAll',
        { nodeId: turnNodeId, selector: '.bg-surface-raised .prose, .bg-surface-raised' },
        sessionId,
        1500,
      )
      const userNodeIds: number[] = Array.isArray(userRes?.nodeIds) ? userRes.nodeIds : []
      if (userNodeIds.length > 0) {
        const htmlRes = await sendCdp('DOM.getOuterHTML', { nodeId: userNodeIds[0] }, sessionId, 1500)
        const text = stripHtmlToReadableText(typeof htmlRes?.outerHTML === 'string' ? htmlRes.outerHTML : '')
        if (text) {
          messages.push({ role: 'user', text: text.slice(0, 3000) })
          continue
        }
      }

      const assistantRes = await sendCdp(
        'DOM.querySelectorAll',
        { nodeId: turnNodeId, selector: '.bg-surface-primary .prose, .prose' },
        sessionId,
        1500,
      )
      const assistantNodeIds: number[] = Array.isArray(assistantRes?.nodeIds) ? assistantRes.nodeIds : []
      if (assistantNodeIds.length > 0) {
        const parts: string[] = []
        for (const proseNodeId of assistantNodeIds.slice(0, 4)) {
          const htmlRes = await sendCdp('DOM.getOuterHTML', { nodeId: proseNodeId }, sessionId, 1500)
          const text = stripHtmlToReadableText(typeof htmlRes?.outerHTML === 'string' ? htmlRes.outerHTML : '')
          if (text) parts.push(text)
        }
        if (parts.length > 0) {
          messages.push({ role: 'assistant', text: parts.join('\n\n---\n\n').slice(0, 3000) })
        }
      }
    }
  } catch { /* non-fatal */ }

  return {
    messages: messages.slice(-30),
    discoveredConversations,
  }
}

