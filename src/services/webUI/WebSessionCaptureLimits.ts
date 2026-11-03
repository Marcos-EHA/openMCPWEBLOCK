/**
 * Limits of one browser capture, kept in one place.
 *
 * The page scripts that read a conversation (ClaudeConversationExtractor.ts and the
 * per-platform scripts in WebSessionConversationSnapshot.ts) keep only the last
 * CAPTURE_WINDOW_MESSAGES messages and cut every message to CAPTURE_MESSAGE_CHARS.
 * Those numbers are still literals inside the page scripts; this module is what the
 * rest of the code uses to decide whether a capture was cut, so the rule exists once.
 */

export const CAPTURE_WINDOW_MESSAGES = 30
export const CAPTURE_MESSAGE_CHARS = 3000

/**
 * A message whose text reached the limit lost its end. A message that is exactly as long
 * as the limit counts as cut too, because the page script cannot tell the two apart.
 */
export function isMessageCut(text: string): boolean {
  return text.length >= CAPTURE_MESSAGE_CHARS
}

/**
 * A capture is cut when its window is full (older messages may exist that the page did not
 * show) or when any message in it was cut. Looking only at the message count, as the capture
 * code did, never noticed a long message losing its end.
 */
export function isCaptureCut(messages: ReadonlyArray<{ text: string }>): boolean {
  return messages.length >= CAPTURE_WINDOW_MESSAGES || messages.some(message => isMessageCut(message.text))
}
