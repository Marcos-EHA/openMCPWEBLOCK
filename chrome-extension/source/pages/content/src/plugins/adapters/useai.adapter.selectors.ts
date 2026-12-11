const USEAI_INPUT_SELECTORS = [
  'textarea[data-testid="chat-input-textarea"]',
  'textarea[placeholder*="Use AI" i]',
  'textarea[placeholder*="Pregúntale" i]',
  'textarea[placeholder*="Ask" i]',
  'textarea[aria-label*="Use AI" i]',
  '[role="textbox"][contenteditable="true"]',
]

export const USEAI_INPUT_SELECTOR = USEAI_INPUT_SELECTORS.join(', ')

const USEAI_SEND_BUTTON_SELECTOR = 'button[data-testid="send-button"]'

export type UseAIInsertionPoint = { container: Element; insertBefore: Element | null }

function isVisible(element: Element): boolean {
  const style = window.getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0
}

export function findUseAIInput(doc: Document = document): HTMLElement | undefined {
  for (const selector of USEAI_INPUT_SELECTORS) {
    const input = Array.from(doc.querySelectorAll<HTMLElement>(selector)).find(candidate =>
      isVisible(candidate) &&
      !(candidate instanceof HTMLTextAreaElement && (candidate.disabled || candidate.readOnly)),
    )
    if (input) return input
  }
  return undefined
}

export function findUseAISendButton(
  input: HTMLElement,
  doc: Document = document,
): HTMLButtonElement | undefined {
  const stableSendButton = Array.from(
    doc.querySelectorAll<HTMLButtonElement>(USEAI_SEND_BUTTON_SELECTOR),
  ).find(button => {
    if (!isVisible(button)) return false
    let ancestor = button.parentElement
    for (let depth = 0; ancestor && depth < 8; depth++, ancestor = ancestor.parentElement) {
      if (ancestor === doc.body || ancestor === doc.documentElement) return false
      if (ancestor.contains(input)) return true
    }
    return false
  })
  if (stableSendButton) return stableSendButton

  const composer = input.closest('form, [data-testid*="composer" i], #inputfielddiv')
  return Array.from(composer?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(button => {
    if (!isVisible(button) || button.disabled || button.getAttribute('aria-disabled') === 'true') return false
    const label = [
      button.getAttribute('aria-label'),
      button.getAttribute('title'),
      button.getAttribute('data-testid'),
      button.innerText,
    ].filter(Boolean).join(' ').toLowerCase()
    return label.includes('enviar') || label.includes('send') || button.type === 'submit'
  })
}

export function findUseAIInsertionPoint(doc: Document = document): UseAIInsertionPoint | null {
  const input = findUseAIInput(doc)
  if (!input) return null

  const sendButton = findUseAISendButton(input, doc)
  if (sendButton?.parentElement) {
    return { container: sendButton.parentElement, insertBefore: sendButton }
  }

  const composer = input.closest('form, [data-testid*="composer" i], #inputfielddiv')
  if (!composer) return null
  return { container: composer, insertBefore: null }
}
