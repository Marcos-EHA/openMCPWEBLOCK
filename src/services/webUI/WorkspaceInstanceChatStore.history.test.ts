import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceInstanceChatStore } from './WorkspaceInstanceChatStore.js'

describe('WorkspaceInstanceChatStore structured history', () => {
  let directory = ''
  let filePath = ''

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-instance-chat-history-'))
    filePath = join(directory, 'chats.jsonl')
  })

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  test('restores delivery, response state and verified model after a restart', async () => {
    const first = new WorkspaceInstanceChatStore(filePath)
    await first.append({
      instanceId: 'relay-one',
      conversationId: 'chat-1',
      role: 'user',
      text: 'hello',
      exchangeId: 'ex-1',
      platformId: 'chatgpt',
      delivery: 'submitted',
    })
    await first.append({
      instanceId: 'relay-one',
      conversationId: 'chat-1',
      role: 'assistant',
      text: 'real answer',
      exchangeId: 'ex-1',
      platformId: 'chatgpt',
      responseState: 'complete',
      model: 'gpt-x',
      modelVerified: true,
    })

    const reopened = new WorkspaceInstanceChatStore(filePath)
    const messages = await reopened.list('relay-one', 'chat-1')
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(messages[0]).toMatchObject({ delivery: 'submitted', exchangeId: 'ex-1', platformId: 'chatgpt' })
    expect(messages[1]).toMatchObject({ responseState: 'complete', model: 'gpt-x', modelVerified: true })
  })

  test('refuses to mark records that are not assistant text as captured responses', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    await expect(store.append({
      instanceId: 'relay-one',
      conversationId: 'main',
      role: 'status',
      text: 'note',
      responseState: 'complete',
    })).rejects.toThrow(TypeError)
    await expect(store.append({
      instanceId: 'relay-one',
      conversationId: 'main',
      role: 'user',
      text: 'question',
      responseState: 'truncated',
    })).rejects.toThrow(TypeError)
    expect(await store.list('relay-one', 'main')).toEqual([])
  })

  test('limits stored diagnostics to 500 characters', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    const message = await store.append({
      instanceId: 'relay-one',
      conversationId: 'main',
      role: 'error',
      text: 'failed',
      diagnostic: 'x'.repeat(2000),
    })
    expect(message.diagnostic?.length).toBe(500)
  })

  test('quarantines unreadable records instead of blocking the whole history', async () => {
    const valid = JSON.stringify({
      id: 'ok-1',
      instanceId: 'relay-one',
      conversationId: 'main',
      role: 'user',
      text: 'kept',
      timestamp: 10,
    })
    await writeFile(filePath, [valid, '{not json', JSON.stringify({ id: 'incomplete' }), '{truncated-record'].join('\n'))

    const store = new WorkspaceInstanceChatStore(filePath)
    expect((await store.list('relay-one', 'main')).map(message => message.text)).toEqual(['kept'])
    expect(store.skippedRecordCount).toBe(3)
    const quarantine = await readFile(`${filePath}.corrupt`, 'utf8')
    expect(quarantine).toContain('{not json')
    expect(quarantine).toContain('{truncated-record')

    await store.append({ instanceId: 'relay-one', conversationId: 'main', role: 'user', text: 'after' })
    const reopened = new WorkspaceInstanceChatStore(filePath)
    expect((await reopened.list('relay-one', 'main')).map(message => message.text)).toEqual(['kept', 'after'])
    expect(reopened.skippedRecordCount).toBe(0)
  })

  test('keeps an exchange unresolved until a verified response, also after a restart', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    const base = { instanceId: 'relay-one', conversationId: 'chat-1' }
    expect(await store.getUnresolvedExchange('relay-one', 'chat-1')).toBeUndefined()

    await store.append({ ...base, role: 'user', text: 'question', exchangeId: 'ex-1' })
    expect(await store.getUnresolvedExchange('relay-one', 'chat-1')).toMatchObject({
      exchangeId: 'ex-1',
      state: 'awaiting-response',
      unresolved: true,
    })

    await store.append({
      ...base,
      role: 'status',
      text: 'pending',
      exchangeId: 'ex-1',
      delivery: 'submitted',
      responseState: 'pending',
    })
    const reopened = new WorkspaceInstanceChatStore(filePath)
    expect(await reopened.getUnresolvedExchange('relay-one', 'chat-1')).toMatchObject({
      state: 'pending',
      delivery: 'submitted',
      unresolved: true,
    })
  })

  test('allows resending only after a complete reply, an unsent failure or a user review', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)

    await store.append({ instanceId: 'relay-one', conversationId: 'chat-ok', role: 'user', text: 'q', exchangeId: 'ex-ok' })
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'chat-ok',
      role: 'assistant',
      text: 'a',
      exchangeId: 'ex-ok',
      responseState: 'complete',
    })
    expect(await store.getUnresolvedExchange('relay-one', 'chat-ok')).toBeUndefined()

    await store.append({ instanceId: 'relay-one', conversationId: 'chat-fail', role: 'user', text: 'q', exchangeId: 'ex-fail' })
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'chat-fail',
      role: 'error',
      text: 'preflight failed',
      exchangeId: 'ex-fail',
      delivery: 'not-sent',
      responseState: 'failed',
    })
    expect(await store.getUnresolvedExchange('relay-one', 'chat-fail')).toBeUndefined()

    await store.append({ instanceId: 'relay-one', conversationId: 'chat-review', role: 'user', text: 'q', exchangeId: 'ex-review' })
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'chat-review',
      role: 'status',
      text: 'unconfirmed',
      exchangeId: 'ex-review',
      delivery: 'unknown',
      responseState: 'indeterminate',
    })
    expect(await store.getUnresolvedExchange('relay-one', 'chat-review')).toMatchObject({ unresolved: true })
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'chat-review',
      role: 'status',
      text: 'reviewed by the user',
      resolvesExchangeId: 'ex-review',
    })
    expect(await store.getUnresolvedExchange('relay-one', 'chat-review')).toBeUndefined()
  })

  test('lists conversation metadata without text and can exclude an instance', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'chat-1',
      role: 'user',
      text: 'private prompt',
      exchangeId: 'ex-1',
      platformId: 'chatgpt',
      timestamp: 100,
    })
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'chat-1',
      role: 'assistant',
      text: 'private answer',
      exchangeId: 'ex-1',
      platformId: 'chatgpt',
      responseState: 'complete',
      model: 'gpt-x',
      modelVerified: true,
      timestamp: 101,
    })
    await store.append({ instanceId: 'relay-two', conversationId: 'main', role: 'user', text: 'other', timestamp: 200 })
    await store.append({ instanceId: 'sentinel', conversationId: 'main', role: 'user', text: 'own thread', timestamp: 300 })

    const all = await store.listConversations({ excludeInstanceIds: ['sentinel'] })
    expect(all.map(summary => summary.instanceId)).toEqual(['relay-two', 'relay-one'])
    expect(JSON.stringify(all)).not.toContain('private')

    const one = await store.listConversations({ instanceId: 'relay-one' })
    expect(one).toHaveLength(1)
    expect(one[0]).toMatchObject({
      conversationId: 'chat-1',
      messageCount: 2,
      platformId: 'chatgpt',
      model: 'gpt-x',
      modelVerified: true,
      lastExchange: { state: 'complete', unresolved: false },
    })
  })

  test('applies the message cap per conversation without evicting other instances', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    for (let index = 0; index < 205; index++) {
      await store.append({ instanceId: 'relay-one', conversationId: 'busy', role: 'user', text: `m${index}` })
    }
    await store.append({ instanceId: 'relay-two', conversationId: 'main', role: 'user', text: 'untouched' })

    const busy = await store.list('relay-one', 'busy')
    expect(busy).toHaveLength(200)
    expect(busy[0]?.text).toBe('m5')
    expect(busy.at(-1)?.text).toBe('m204')
    expect((await store.list('relay-two', 'main')).map(message => message.text)).toEqual(['untouched'])
  })

  test('drops whole least-recently-active conversations when the global cap is exceeded', async () => {
    const lines: string[] = []
    for (let conversation = 0; conversation < 5; conversation++) {
      for (let index = 0; index < 200; index++) {
        lines.push(JSON.stringify({
          id: `c${conversation}-${index}`,
          instanceId: 'relay-one',
          conversationId: `chat-${conversation}`,
          role: 'user',
          text: `t${index}`,
          timestamp: conversation * 1000 + index,
        }))
      }
    }
    await writeFile(filePath, `${lines.join('\n')}\n`)

    const store = new WorkspaceInstanceChatStore(filePath)
    await store.append({ instanceId: 'relay-one', conversationId: 'chat-5', role: 'user', text: 'newest' })

    expect(await store.list('relay-one', 'chat-0')).toEqual([])
    for (const conversation of [1, 2, 3, 4]) {
      expect(await store.list('relay-one', `chat-${conversation}`)).toHaveLength(200)
    }
    expect((await store.list('relay-one', 'chat-5')).map(message => message.text)).toEqual(['newest'])

    const reopened = new WorkspaceInstanceChatStore(filePath)
    expect(await reopened.list('relay-one', 'chat-0')).toEqual([])
    expect(await reopened.list('relay-one', 'chat-4')).toHaveLength(200)
  })

  test('keeps structured fields when a provisional conversation is moved', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    await store.append({
      instanceId: 'local-antigravity-1',
      conversationId: 'new',
      role: 'user',
      text: 'continue',
      exchangeId: 'ex-1',
      delivery: 'submitted',
    })
    await store.moveConversation('local-antigravity-1', 'new', 'chat-123')

    const moved = await store.list('local-antigravity-1', 'chat-123')
    expect(moved[0]).toMatchObject({ exchangeId: 'ex-1', delivery: 'submitted' })
    expect(await store.list('local-antigravity-1', 'new')).toEqual([])
  })

  test('moves only the selected exchange into the identified conversation', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'new',
      role: 'status',
      text: 'unassociated old history',
    })
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'new',
      role: 'user',
      text: 'question',
      exchangeId: 'ex-1',
    })
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'new',
      role: 'assistant',
      text: 'answer',
      exchangeId: 'ex-1',
      responseState: 'complete',
    })
    await store.append({
      instanceId: 'relay-one',
      conversationId: 'new',
      role: 'user',
      text: 'another question',
      exchangeId: 'ex-2',
    })
    await store.append({
      instanceId: 'relay-two',
      conversationId: 'new',
      role: 'user',
      text: 'other instance',
      exchangeId: 'ex-1',
    })

    expect(await store.moveExchange('relay-one', 'new', 'claude-chat-123', 'ex-1')).toBe(2)
    expect((await store.list('relay-one', 'claude-chat-123')).map(message => message.text)).toEqual([
      'question',
      'answer',
    ])
    expect((await store.list('relay-one', 'new')).map(message => message.text)).toEqual([
      'unassociated old history',
      'another question',
    ])
    expect((await store.list('relay-two', 'new')).map(message => message.text)).toEqual(['other instance'])
  })
})
