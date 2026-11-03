import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPersistedSnapshots, persistSnapshotWithTabs } from './WebSessionContextAggregator.js'
import type { ConversationMessage } from './WebSessionConversationSnapshot.js'

// Persistence rules for the browser snapshots that feed an instance card and any context handoff.
// Every test redirects LOCALAPPDATA to a temporary folder, so real workspace data is never touched.

const pageUrl = 'https://claude.ai/chat/conversation-1'
const user = (text: string): ConversationMessage => ({ role: 'user', text })
const assistant = (text: string): ConversationMessage => ({ role: 'assistant', text })

let previousLocalAppData: string | undefined
let directory: string

beforeEach(async () => {
  previousLocalAppData = process.env.LOCALAPPDATA
  directory = await mkdtemp(join(tmpdir(), 'workspace-snapshot-persistence-'))
  process.env.LOCALAPPDATA = directory
})

afterEach(async () => {
  if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = previousLocalAppData
  await rm(directory, { recursive: true, force: true })
})

function capture(sourceId: string, messages: ConversationMessage[], minute: number): void {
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
function savedTexts(sourceId: string): { primary: string[]; tab: string[] } {
  const saved = getPersistedSnapshots(sourceId)
  expect(saved).toHaveLength(1)
  return {
    primary: saved[0]!.messages.map(message => message.text),
    tab: saved[0]!.tabs?.[0]?.messages.map(message => message.text) ?? [],
  }
}

describe('persisted conversation snapshots', () => {
  test('keeps two instances separate even when both show the same page URL', () => {
    capture('instance-a', [user('A prompt 1'), assistant('A reply 1')], 0)
    capture('instance-b', [user('B prompt 1'), assistant('B reply 1')], 1)
    capture('instance-a', [assistant('A reply 1'), user('A prompt 2'), assistant('A reply 2')], 2)

    const a = ['A prompt 1', 'A reply 1', 'A prompt 2', 'A reply 2']
    const b = ['B prompt 1', 'B reply 1']
    expect(savedTexts('instance-a')).toEqual({ primary: a, tab: a })
    expect(savedTexts('instance-b')).toEqual({ primary: b, tab: b })
    expect(getPersistedSnapshots('instance-never-captured')).toEqual([])
  })

  test('replaces a reply captured while it was still streaming instead of duplicating the exchange', () => {
    capture('instance-a', [user('prompt 1'), assistant('Let me check')], 0)
    capture('instance-a', [user('prompt 1'), assistant('Let me check the port first.')], 1)

    const expected = ['prompt 1', 'Let me check the port first.']
    expect(savedTexts('instance-a')).toEqual({ primary: expected, tab: expected })
  })

  test('replaces a streaming reply even when newer messages appear in the same capture', () => {
    capture('instance-a', [user('prompt 1'), assistant('Let me check')], 0)
    capture('instance-a', [
      user('prompt 1'),
      assistant('Let me check the port first.'),
      user('prompt 2'),
      assistant('Done.'),
    ], 1)

    const expected = ['prompt 1', 'Let me check the port first.', 'prompt 2', 'Done.']
    expect(savedTexts('instance-a')).toEqual({ primary: expected, tab: expected })
  })

  test('does not collapse a repeated user prompt into the earlier one', () => {
    capture('instance-a', [user('continue'), assistant('part 1')], 0)
    capture('instance-a', [assistant('part 1'), user('continue'), assistant('part 2')], 1)

    const expected = ['continue', 'part 1', 'continue', 'part 2']
    expect(savedTexts('instance-a')).toEqual({ primary: expected, tab: expected })
  })
})
