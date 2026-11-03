import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceInstanceChatStore } from './WorkspaceInstanceChatStore.js'

describe('WorkspaceInstanceChatStore retention', () => {
  let directory = ''
  let filePath = ''

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-instance-chat-retention-'))
    filePath = join(directory, 'chats.jsonl')
  })

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  function record(conversation: number, index: number, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({
      id: `c${conversation}-${index}`,
      instanceId: 'relay-one',
      conversationId: `chat-${conversation}`,
      role: 'user',
      text: `t${index}`,
      timestamp: conversation * 1000 + index,
      ...extra,
    })
  }

  test('keeps a conversation with an unresolved exchange when the global cap evicts others', async () => {
    const lines: string[] = []
    for (let conversation = 0; conversation < 5; conversation++) {
      for (let index = 0; index < 200; index++) {
        const stuck = conversation === 0 && index === 199
        lines.push(record(conversation, index, stuck ? { exchangeId: 'ex-stuck', delivery: 'unknown' } : {}))
      }
    }
    await writeFile(filePath, `${lines.join('\n')}\n`)

    const store = new WorkspaceInstanceChatStore(filePath)
    await store.append({ instanceId: 'relay-one', conversationId: 'chat-5', role: 'user', text: 'newest' })

    expect(await store.getUnresolvedExchange('relay-one', 'chat-0')).toMatchObject({ exchangeId: 'ex-stuck', unresolved: true })
    expect(await store.list('relay-one', 'chat-0')).toHaveLength(200)
    expect(await store.list('relay-one', 'chat-1')).toEqual([])
    expect(await store.list('relay-one', 'chat-4')).toHaveLength(200)
    expect((await store.list('relay-one', 'chat-5')).map(message => message.text)).toEqual(['newest'])

    const reopened = new WorkspaceInstanceChatStore(filePath)
    expect(await reopened.getUnresolvedExchange('relay-one', 'chat-0')).toMatchObject({ unresolved: true })
    expect(await reopened.list('relay-one', 'chat-1')).toEqual([])
  })
})
