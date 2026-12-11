import { mcpClient } from '../core/mcp-client'
import { useConnectionStore } from '../stores/connection.store'
import { logMessage } from '../utils/helpers'

type MessageRole = 'user' | 'assistant'

const CAPTURE_STATUS_INTERVAL_MS = 60_000
const CONVERSATION_CHECK_INTERVAL_MS = 2_000
const USER_SETTLE_DELAY_MS = 700
const ASSISTANT_SETTLE_DELAY_MS = 1_800

const MESSAGE_SELECTORS: Array<{ selector: string; role: MessageRole }> = [
  { selector: 'main [data-message-author-role="user"]', role: 'user' },
  { selector: 'main [data-message-author-role="assistant"]', role: 'assistant' },
  { selector: 'main [data-testid="user-message"]', role: 'user' },
  { selector: 'main [data-testid="assistant-message"]', role: 'assistant' },
  { selector: 'main [data-test-id="user-query"]', role: 'user' },
  { selector: 'main [data-test-id="model-response"]', role: 'assistant' },
]

interface PendingMessage {
  role: MessageRole
  text: string
  signature: string
  timer?: ReturnType<typeof setTimeout>
}

let observer: MutationObserver | undefined
let statusTimer: ReturnType<typeof setInterval> | undefined
let conversationTimer: ReturnType<typeof setInterval> | undefined
let captureEnabled = false
let sentinelReviewEnabled = false
let lastReportedError = ''
let lastConversationId = ''
let stopped = true
const pendingMessages = new Map<Element, PendingMessage>()
const capturedSignatures = new Set<string>()
const reviewedSignatures = new Set<string>()
const cachedMessageText = new WeakMap<Element, string>()
const dirtyMessageElements = new WeakSet<Element>()
const CAPTURE_IGNORE_MUTATION_SELECTOR =
  'textarea, input, form, [contenteditable="true"], .ProseMirror, [role="textbox"], #mcp-sidebar-shadow-host, #mcp-popover-container'
const COMBINED_MESSAGE_SELECTOR = MESSAGE_SELECTORS.map(item => item.selector).join(', ')

function handleCaptureMutations(mutations: MutationRecord[]): void {
  let hasRelevantMutation = false
  for (const mutation of mutations) {
    const targetEl =
      mutation.target.nodeType === Node.ELEMENT_NODE
        ? (mutation.target as Element)
        : mutation.target.parentElement
    if (targetEl?.closest(CAPTURE_IGNORE_MUTATION_SELECTOR)) {
      continue
    }
    const ancestorMessage = targetEl?.closest(COMBINED_MESSAGE_SELECTOR)
    if (ancestorMessage) {
      dirtyMessageElements.add(ancestorMessage)
      cachedMessageText.delete(ancestorMessage)
    }
    hasRelevantMutation = true
  }
  if (hasRelevantMutation) {
    scheduleScan()
  }
}

function syncObserverState(): void {
  const shouldObserve = !stopped && (captureEnabled || sentinelReviewEnabled)
  if (shouldObserve && !observer) {
    observer = new MutationObserver(handleCaptureMutations)
    observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true })
  } else if (!shouldObserve && observer) {
    observer.disconnect()
    observer = undefined
  }
}

function getVisibleMessageNodes(): Array<{ element: Element; role: MessageRole }> {
  const found = new Map<Element, MessageRole>()
  let matchedSelectorGroups = 0
  for (const { selector, role } of MESSAGE_SELECTORS) {
    const nodes = document.querySelectorAll(selector)
    if (nodes.length > 0) matchedSelectorGroups++
    for (let i = 0; i < nodes.length; i++) {
      const element = nodes[i]!
      if (element.closest('textarea, input, [contenteditable="true"]')) continue
      const style = getComputedStyle(element)
      if (style.display === 'none' || style.visibility === 'hidden' || element.getClientRects().length === 0) continue
      found.set(element, role)
    }
  }
  const entries = [...found.entries()].map(([element, role]) => ({ element, role }))
  if (matchedSelectorGroups <= 1) {
    return entries
  }
  return entries.sort((left, right) => {
    const relation = left.element.compareDocumentPosition(right.element)
    if (relation & Node.DOCUMENT_POSITION_FOLLOWING) return -1
    if (relation & Node.DOCUMENT_POSITION_PRECEDING) return 1
    return 0
  })
}

function getMessageText(element: Element, isRecent = true): string {
  if (!isRecent && !dirtyMessageElements.has(element) && !hasBusyAncestor(element)) {
    const cached = cachedMessageText.get(element)
    if (cached !== undefined) return cached
  }
  const copy = element.cloneNode(true) as Element
  copy.querySelectorAll('button, svg, input, textarea, [aria-hidden="true"]').forEach(node => node.remove())
  const text = (copy as HTMLElement).innerText?.trim() || copy.textContent?.trim() || ''
  cachedMessageText.set(element, text)
  dirtyMessageElements.delete(element)
  return text
}

function hashMessage(role: MessageRole, position: number, text: string): string {
  const value = `${location.pathname}\u0000${role}\u0000${position}\u0000${text}`
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193)
    second = Math.imul(second ^ code, 0x85ebca6b)
  }
  return `${first >>> 0}-${second >>> 0}`
}

function hasBusyAncestor(element: Element): boolean {
  return element.closest('[aria-busy="true"]') !== null
}

function baselineVisibleMessagesForSentinel(): void {
  getVisibleMessageNodes().forEach(({ element, role }, position) => {
    const text = getMessageText(element)
    if (text) reviewedSignatures.add(hashMessage(role, position, text))
  })
}

function scheduleCapture(element: Element, role: MessageRole, text: string, position: number): void {
  const previous = pendingMessages.get(element)
  if (previous?.role === role && previous.text === text) return
  if (previous) clearTimeout(previous.timer)

  const signature = hashMessage(role, position, text)
  const delay = role === 'assistant' ? ASSISTANT_SETTLE_DELAY_MS : USER_SETTLE_DELAY_MS
  const pending: PendingMessage = { role, text, signature }
  const attemptCapture = () => {
    const current = pendingMessages.get(element)
    if (current !== pending || (!captureEnabled && !sentinelReviewEnabled) || stopped) return
    if (hasBusyAncestor(element)) {
      pending.timer = setTimeout(attemptCapture, 1_000)
      return
    }
    const captureThisMessage = captureEnabled && !capturedSignatures.has(signature)
    const reviewThisMessage = sentinelReviewEnabled && !reviewedSignatures.has(signature)
    if (!captureThisMessage && !reviewThisMessage) {
      pendingMessages.delete(element)
      return
    }
    const actions: Array<{ kind: 'capture' | 'review'; promise: Promise<void> }> = []
    if (captureThisMessage) {
      capturedSignatures.add(signature)
      actions.push({ kind: 'capture', promise: mcpClient.sendWorkspaceContextCapture({
        action: 'capture',
        role,
        text,
        platformId: location.hostname,
        conversationId: lastConversationId,
      }).then(response => {
        if (!response || response.isError) {
          capturedSignatures.delete(signature)
          return
        }
        const result = parseToolResponse(response)
        if (!result) return
        if (result.omitted === true && result.reason === 'sensitive-content-omitted') return
        if (result.stored !== true) {
          captureEnabled = false
          syncObserverState()
        }
      }) })
    }
    if (reviewThisMessage) {
      reviewedSignatures.add(signature)
      actions.push({ kind: 'review', promise: mcpClient.sendWorkspaceContextCapture({
        action: 'sentinel-review',
        role,
        text: text.slice(0, 6000),
        platformId: location.hostname,
        conversationId: lastConversationId,
      }).then(response => {
        if (!response || response.isError) {
          reviewedSignatures.delete(signature)
          return
        }
        const result = parseToolResponse(response)
        if (result?.reason === 'instance-not-authorized') {
          sentinelReviewEnabled = false
          syncObserverState()
        }
      }) })
    }
    void Promise.allSettled(actions.map(action => action.promise)).then(results => {
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          const kind = actions[index]!.kind
          if (kind === 'capture') capturedSignatures.delete(signature)
          else reviewedSignatures.delete(signature)
          reportError(result.reason)
        }
      })
    }).finally(() => {
      if (pendingMessages.get(element) === pending) pendingMessages.delete(element)
    })
  }
  pending.timer = setTimeout(attemptCapture, delay)
  pendingMessages.set(element, pending)
}

let scanTimer: ReturnType<typeof setTimeout> | undefined
function scheduleScan(): void {
  if ((!captureEnabled && !sentinelReviewEnabled) || stopped || scanTimer) return
  scanTimer = setTimeout(() => {
    scanTimer = undefined
    scanMessages()
  }, 1_500)
}

function scanMessages(): void {
  if ((!captureEnabled && !sentinelReviewEnabled) || stopped) return
  const nodes = getVisibleMessageNodes()
  const total = nodes.length
  nodes.forEach(({ element, role }, position) => {
    const text = getMessageText(element, position >= total - 3)
    if (text) scheduleCapture(element, role, text, position)
  })
}

function cancelPendingCaptures(): void {
  for (const pending of pendingMessages.values()) {
    if (pending.timer) clearTimeout(pending.timer)
  }
  pendingMessages.clear()
}

function checkConversation(): void {
  const conversationId = location.pathname
  if (conversationId === lastConversationId) return
  lastConversationId = conversationId
  cancelPendingCaptures()
  scanMessages()
}

function parseToolResponse(response: unknown): Record<string, unknown> | null {
  try {
    if (typeof response === 'string') {
      const parsed: unknown = JSON.parse(response)
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
      return null
    }
    if (response && typeof response === 'object') {
      const object = response as Record<string, unknown>
      if (typeof object.result === 'string') return parseToolResponse(object.result)
      if (Array.isArray(object.content)) {
        const text = object.content.find((item): item is { text: string } =>
          Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string'),
        )?.text
        if (text) return parseToolResponse(text)
      }
      return object
    }
  } catch {
    return null
  }
  return null
}

function reportError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  if (message && message !== lastReportedError) {
    logMessage(`[PageConversationCapture] ${message}`)
    lastReportedError = message
  }
}

async function refreshCaptureStatus(): Promise<void> {
  try {
    const conversationId = location.pathname
    if (conversationId !== lastConversationId) {
      lastConversationId = conversationId
      cancelPendingCaptures()
    }
    if (useConnectionStore.getState().status !== 'connected') {
      captureEnabled = false
      sentinelReviewEnabled = false
      syncObserverState()
      cancelPendingCaptures()
      return
    }
    const response = await mcpClient.sendWorkspaceContextCapture({ action: 'status' })
    if (!response || response.isError) {
      captureEnabled = false
      sentinelReviewEnabled = false
      syncObserverState()
      cancelPendingCaptures()
      return
    }
    const status = parseToolResponse(response)
    if (!status) {
      captureEnabled = false
      sentinelReviewEnabled = false
      syncObserverState()
      cancelPendingCaptures()
      return
    }
    const captureWasEnabled = captureEnabled
    const reviewWasEnabled = sentinelReviewEnabled
    captureEnabled = status.captureEnabled === true ||
      (status.captureEnabled === undefined && status.enabled === true)
    sentinelReviewEnabled = status.sentinelReviewEnabled === true
    syncObserverState()
    if (sentinelReviewEnabled && !reviewWasEnabled) baselineVisibleMessagesForSentinel()
    lastReportedError = ''
    if (!captureEnabled && !sentinelReviewEnabled) cancelPendingCaptures()
    if ((captureEnabled && !captureWasEnabled) || (sentinelReviewEnabled && !reviewWasEnabled)) scanMessages()
  } catch {
    captureEnabled = false
    sentinelReviewEnabled = false
    syncObserverState()
    cancelPendingCaptures()
  }
}

export function startPageConversationCapture(): void {
  if (!stopped) return
  stopped = false
  lastConversationId = location.pathname
  void refreshCaptureStatus()
  statusTimer = setInterval(() => void refreshCaptureStatus(), CAPTURE_STATUS_INTERVAL_MS)
  conversationTimer = setInterval(checkConversation, CONVERSATION_CHECK_INTERVAL_MS)
}

export function stopPageConversationCapture(): void {
  stopped = true
  captureEnabled = false
  sentinelReviewEnabled = false
  cancelPendingCaptures()
  syncObserverState()
  if (statusTimer) clearInterval(statusTimer)
  statusTimer = undefined
  if (conversationTimer) clearInterval(conversationTimer)
  conversationTimer = undefined
}
