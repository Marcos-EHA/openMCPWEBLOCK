import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPersistedSnapshots, persistSnapshotWithTabs } from './WebSessionContextAggregator.js'
import {
  captureWebConversationSnapshot,
  resolveSnapshotConversation,
  type ConversationSnapshot,
} from './WebSessionConversationSnapshot.js'

describe('web conversation recovery capture', () => {
  test('selects only the requested conversation and reports ambiguous legacy identities', () => {
    const snapshot = (conversationUrl: string, text: string): ConversationSnapshot => ({
      sourceId: 'relay-one',
      platformId: 'chatgpt',
      conversationUrl,
      messages: [{ role: 'assistant', text }],
      capturedAt: '2026-10-20T00:00:00.000Z',
      pageTitle: text,
      truncated: false,
    })
    const snapshots = [
      snapshot('https://chatgpt.com/c/chat-1', 'first'),
      snapshot('https://chatgpt.com/c/chat-2', 'second'),
    ]
    const resolveId = (_platformId: string, url: string) => new URL(url).pathname.split('/').at(-1) || 'main'

    expect(resolveSnapshotConversation(snapshots, 'chatgpt', resolveId, 'chat-2').match?.tab.messages[0]?.text)
      .toBe('second')
    expect(resolveSnapshotConversation(snapshots, 'chatgpt', () => 'main').ambiguous).toBe(true)
  })

  test('accumulates newly visible browser messages across snapshots per conversation', async () => {
    const previousLocalAppData = process.env.LOCALAPPDATA
    const directory = await mkdtemp(join(tmpdir(), 'workspace-conversation-snapshots-'))
    process.env.LOCALAPPDATA = directory
    const sourceId = `relay-${crypto.randomUUID()}`
    const url = 'https://chatgpt.com/c/chat-1'
    const tab = (texts: string[]) => ({
      tabUrl: url,
      tabTitle: 'Chat',
      messages: texts.map(text => ({
        role: text.startsWith('prompt') ? 'user' as const : 'assistant' as const,
        text,
      })),
    })
    try {
      persistSnapshotWithTabs({
        sourceId,
        platformId: 'chatgpt',
        conversationUrl: url,
        messages: tab(['prompt 1', 'reply 1']).messages,
        capturedAt: '2026-11-01T10:00:00.000Z',
        pageTitle: 'Chat',
        truncated: false,
        tabs: [tab(['prompt 1', 'reply 1'])],
      })
      persistSnapshotWithTabs({
        sourceId,
        platformId: 'chatgpt',
        conversationUrl: url,
        messages: tab(['reply 1', 'prompt 2', 'reply 2']).messages,
        capturedAt: '2026-11-01T10:01:00.000Z',
        pageTitle: 'Chat',
        truncated: false,
        tabs: [tab(['reply 1', 'prompt 2', 'reply 2'])],
      })

      const saved = getPersistedSnapshots(sourceId)
      expect(saved).toHaveLength(1)
      expect(saved[0]?.messages.map(message => message.text)).toEqual([
        'prompt 1',
        'reply 1',
        'prompt 2',
        'reply 2',
      ])
      expect(saved[0]?.tabs?.[0]?.messages.map(message => message.text)).toEqual([
        'prompt 1',
        'reply 1',
        'prompt 2',
        'reply 2',
      ])
    } finally {
      if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = previousLocalAppData
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('does not apply the ChatGPT extractor to platforms without a verified adapter', async () => {
    await expect(captureWebConversationSnapshot(9222, 'gemini', 'relay-gemini'))
      .rejects.toThrow('No hay un extractor de conversación implementado para gemini.')
  })
})
