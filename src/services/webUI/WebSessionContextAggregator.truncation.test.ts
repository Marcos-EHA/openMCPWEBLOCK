import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPersistedSnapshots, persistSnapshotWithTabs } from './WebSessionContextAggregator.js'
import { CAPTURE_MESSAGE_CHARS, CAPTURE_WINDOW_MESSAGES } from './WebSessionCaptureLimits.js'
import type { ConversationMessage } from './WebSessionConversationSnapshot.js'

// Pins the truncated flag the aggregator stores for a conversation that was open in a second tab.
// Like the persistence tests, every test redirects LOCALAPPDATA to a temporary folder, so the real
// workspace snapshots are never touched.

const sourceId = 'instance-a'
const mainUrl = 'https://claude.ai/chat/main-conversation'
const otherUrl = 'https://claude.ai/chat/other-conversation'
const user = (text: string): ConversationMessage => ({ role: 'user', text })
const assistant = (text: string): ConversationMessage => ({ role: 'assistant', text })

let previousLocalAppData: string | undefined
let directory: string

beforeEach(async () => {
  previousLocalAppData = process.env.LOCALAPPDATA
  directory = await mkdtemp(join(tmpdir(), 'workspace-snapshot-truncated-'))
  process.env.LOCALAPPDATA = directory
})

afterEach(async () => {
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = previousLocalAppData
  await rm(directory, { recursive: true, force: true })
})

// The main tab is always short; only the second tab changes between tests.
function captureWithSecondTab(secondTabMessages: ConversationMessage[]): void {
  const mainMessages = [user('Main prompt'), assistant('Main reply')]
  persistSnapshotWithTabs({
    sourceId,
    platformId: 'claude',
    conversationUrl: mainUrl,
    messages: mainMessages,
    capturedAt: '2026-11-02T10:00:00.000Z',
    pageTitle: 'Claude',
    truncated: false,
    tabs: [
      { tabUrl: mainUrl, tabTitle: 'Claude', messages: mainMessages },
      { tabUrl: otherUrl, tabTitle: 'Claude', messages: secondTabMessages },
    ],
  })
}

function savedConversation(url: string) {
  const saved = getPersistedSnapshots(sourceId).find(snapshot => snapshot.conversationUrl === url)
  expect(saved).toBeDefined()
  return saved!
}

describe('truncated flag of a conversation captured from a second tab', () => {
  test('is not set for a short conversation', () => {
    captureWithSecondTab([user('Short prompt'), assistant('Short reply')])
    expect(savedConversation(otherUrl).truncated).toBe(false)
  })

  test('is set when a message reached the character limit, even with few messages', () => {
    // The previous rule only counted messages, so this case was saved as complete.
    captureWithSecondTab([user('Prompt'), assistant('a'.repeat(CAPTURE_MESSAGE_CHARS))])
    expect(savedConversation(otherUrl).truncated).toBe(true)
  })

  test('is set when the message window is full', () => {
    captureWithSecondTab(Array.from({ length: CAPTURE_WINDOW_MESSAGES }, (_, index) => user(`Prompt ${index}`)))
    expect(savedConversation(otherUrl).truncated).toBe(true)
  })

  test('does not leak the cut of the second tab into the main conversation', () => {
    captureWithSecondTab([user('Prompt'), assistant('a'.repeat(CAPTURE_MESSAGE_CHARS))])
    expect(savedConversation(mainUrl).truncated).toBe(false)
  })
})
