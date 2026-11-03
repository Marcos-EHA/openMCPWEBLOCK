import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPersistedSnapshots, persistSnapshotWithTabs } from './WebSessionContextAggregator.js'
import type { ConversationMessage } from './WebSessionConversationSnapshot.js'

// History stored before the Claude extractor was fixed holds only user messages, some of them
// twice (nested containers were counted once per wrapper). The first capture that has replies
// has to replace that history instead of being appended behind it.
// Every test redirects LOCALAPPDATA to a temporary folder, so real workspace data is never touched.

const pageUrl = 'https://claude.ai/chat/conversation-migration'
const sourceId = 'instance-a'
const user = (text: string): ConversationMessage => ({ role: 'user', text })
const assistant = (text: string): ConversationMessage => ({ role: 'assistant', text })

let previousLocalAppData: string | undefined
let directory: string

beforeEach(async () => {
  previousLocalAppData = process.env.LOCALAPPDATA
  directory = await mkdtemp(join(tmpdir(), 'workspace-snapshot-migration-'))
  process.env.LOCALAPPDATA = directory
})

afterEach(async () => {
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = previousLocalAppData
  await rm(directory, { recursive: true, force: true })
})

function capture(messages: ConversationMessage[], minute: number): void {
  persistSnapshotWithTabs({
    sourceId,
    platformId: 'claude',
    conversationUrl: pageUrl,
    messages,
    capturedAt: `2026-11-02T10:${String(minute).padStart(2, '0')}:00.000Z`,
    pageTitle: 'Claude',
    truncated: false,
    tabs: [{ tabUrl: pageUrl, tabTitle: 'Claude', messages }],
  })
}

// The card shows tab.messages of the persisted snapshot, so both views are checked.
function savedTexts(): { primary: string[]; tab: string[] } {
  const saved = getPersistedSnapshots(sourceId)
  expect(saved).toHaveLength(1)
  return {
    primary: saved[0]!.messages.map(message => message.text),
    tab: saved[0]!.tabs?.[0]?.messages.map(message => message.text) ?? [],
  }
}

describe('first capture with replies after a user-only history', () => {
  test('replaces a user-only history that holds repeated prompts', () => {
    capture([user('Prompt 1'), user('Prompt 1'), user('Prompt 2'), user('Prompt 2')], 0)
    capture([user('Prompt 1'), assistant('Reply 1'), user('Prompt 2'), assistant('Reply 2')], 1)
    const expected = ['Prompt 1', 'Reply 1', 'Prompt 2', 'Reply 2']
    expect(savedTexts()).toEqual({ primary: expected, tab: expected })
  })

  test('leaves no repeated prompt behind when only the first prompt overlaps', () => {
    capture([user('Prompt 1'), user('Prompt 1')], 0)
    capture([user('Prompt 1'), assistant('Reply 1')], 1)
    const expected = ['Prompt 1', 'Reply 1']
    expect(savedTexts()).toEqual({ primary: expected, tab: expected })
  })

  test('keeps merging normally while the capture still has no reply', () => {
    capture([user('Prompt 1')], 0)
    capture([user('Prompt 1'), user('Prompt 2')], 1)
    const expected = ['Prompt 1', 'Prompt 2']
    expect(savedTexts()).toEqual({ primary: expected, tab: expected })
  })

  test('does not replace a history that already has replies', () => {
    capture([user('Prompt 1'), assistant('Reply 1')], 0)
    capture([assistant('Reply 1'), user('Prompt 2'), assistant('Reply 2')], 1)
    const expected = ['Prompt 1', 'Reply 1', 'Prompt 2', 'Reply 2']
    expect(savedTexts()).toEqual({ primary: expected, tab: expected })
  })
})
