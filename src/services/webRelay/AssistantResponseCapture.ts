export interface AssistantResponseSnapshot {
  messageCount: number
  text: string | null
}

export function isAssistantResponseReady(
  previous: AssistantResponseSnapshot,
  current: AssistantResponseSnapshot,
  generationObserved: boolean,
  elapsedMs: number,
): boolean {
  const text = current.text?.trim()
  if (!text) return false

  const hasNewMessage = current.messageCount > previous.messageCount
  const textChanged = text !== previous.text?.trim()
  const hasResponseEvidence = hasNewMessage || textChanged

  return hasResponseEvidence && (generationObserved || elapsedMs >= 12_000)
}
