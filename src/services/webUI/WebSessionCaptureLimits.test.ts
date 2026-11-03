import { describe, expect, test } from 'bun:test'
import {
  CAPTURE_MESSAGE_CHARS,
  CAPTURE_WINDOW_MESSAGES,
  isCaptureCut,
  isMessageCut,
} from './WebSessionCaptureLimits.js'

const message = (length: number) => ({ text: 'a'.repeat(length) })

describe('capture limits', () => {
  test('keeps the limits the page scripts still use as literals', () => {
    expect(CAPTURE_WINDOW_MESSAGES).toBe(30)
    expect(CAPTURE_MESSAGE_CHARS).toBe(3000)
  })

  test('treats a message as cut once it reaches the character limit', () => {
    expect(isMessageCut('')).toBe(false)
    expect(isMessageCut('a'.repeat(CAPTURE_MESSAGE_CHARS - 1))).toBe(false)
    expect(isMessageCut('a'.repeat(CAPTURE_MESSAGE_CHARS))).toBe(true)
    expect(isMessageCut('a'.repeat(CAPTURE_MESSAGE_CHARS + 1))).toBe(true)
  })

  test('does not mark a short capture as cut', () => {
    expect(isCaptureCut([])).toBe(false)
    expect(isCaptureCut([message(10), message(CAPTURE_MESSAGE_CHARS - 1)])).toBe(false)
    expect(isCaptureCut(Array.from({ length: CAPTURE_WINDOW_MESSAGES - 1 }, () => message(10)))).toBe(false)
  })

  test('marks a capture as cut when its window is full', () => {
    expect(isCaptureCut(Array.from({ length: CAPTURE_WINDOW_MESSAGES }, () => message(10)))).toBe(true)
  })

  test('marks a capture as cut when one message lost its end, even with few messages', () => {
    // The old rule only looked at the message count and missed this case.
    expect(isCaptureCut([message(161), message(CAPTURE_MESSAGE_CHARS)])).toBe(true)
  })
})
