import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceInstanceChatStore } from './WorkspaceInstanceChatStore.js'

/**
 * A new web chat has no real conversation id until its first message is sent
 * (Claude shows /new, then /chat/<id>). The first exchange is therefore stored
 * under a provisional id ('main' or 'new') and must move to the real id without
 * dragging along unrelated history stored under the same provisional id.
 */
describe('WorkspaceInstanceChatStore exchange-scoped conversation identity', () => {
  let directory = ''
  let filePath = ''

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'workspace-instance-chat-exchange-'))
    filePath = join(directory, 'chats.jsonl')
  })

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  const ids = (messages: Array<{ exchangeId?: string }>) => messages.map(message => message.exchangeId)

  async function seedUnassociatedHistoryAndPendingExchange(store: WorkspaceInstanceChatStore): Promise<void> {
    await store.append({ instanceId: 'relay-one', conversationId: 'main', role: 'user', text: 'old question', exchangeId: 'ex-old', delivery: 'submitted' })
    await store.append({ instanceId: 'relay-one', conversationId: 'main', role: 'assistant', text: 'old answer', exchangeId: 'ex-old', responseState: 'complete' })
    await store.append({ instanceId: 'relay-one', conversationId: 'main', role: 'user', text: 'first message of a new chat', exchangeId: 'ex-new', delivery: 'submitted' })
    await store.append({ instanceId: 'relay-one', conversationId: 'main', role: 'status', text: 'Mensaje enviado; la respuesta todavía está pendiente.', exchangeId: 'ex-new', delivery: 'submitted', responseState: 'pending' })
  }

  test('moveConversation relabels every record under the provisional id, including unrelated history', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    await seedUnassociatedHistoryAndPendingExchange(store)

    await store.moveConversation('relay-one', 'main', 'chat-new')

    expect(ids(await store.list('relay-one', 'chat-new'))).toEqual(['ex-old', 'ex-old', 'ex-new', 'ex-new'])
    expect(await store.list('relay-one', 'main')).toEqual([])
  })

  test('moveExchange moves only the records of that exchange', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    await seedUnassociatedHistoryAndPendingExchange(store)

    const moved = await store.moveExchange('relay-one', 'main', 'chat-new', 'ex-new')

    expect(moved).toBe(2)
    expect(ids(await store.list('relay-one', 'chat-new'))).toEqual(['ex-new', 'ex-new'])
    expect(ids(await store.list('relay-one', 'main'))).toEqual(['ex-old', 'ex-old'])
  })

  test('a pending exchange stays unresolved under the real id and no longer blocks the provisional one', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    await seedUnassociatedHistoryAndPendingExchange(store)
    expect((await store.getUnresolvedExchange('relay-one', 'main'))?.exchangeId).toBe('ex-new')

    await store.moveExchange('relay-one', 'main', 'chat-new', 'ex-new')

    expect(await store.getUnresolvedExchange('relay-one', 'chat-new')).toMatchObject({
      exchangeId: 'ex-new',
      state: 'pending',
      unresolved: true,
    })
    expect(await store.getUnresolvedExchange('relay-one', 'main')).toBeUndefined()
  })

  test('does not touch other instances or exchanges that are not under the source id', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    await seedUnassociatedHistoryAndPendingExchange(store)
    await store.append({ instanceId: 'relay-two', conversationId: 'main', role: 'user', text: 'other instance', exchangeId: 'ex-two', delivery: 'submitted' })

    expect(await store.moveExchange('relay-one', 'main', 'chat-new', 'ex-two')).toBe(0)
    expect(await store.moveExchange('relay-two', 'main', 'chat-two', 'ex-new')).toBe(0)

    expect(ids(await store.list('relay-one', 'main'))).toEqual(['ex-old', 'ex-old', 'ex-new', 'ex-new'])
    expect(ids(await store.list('relay-two', 'main'))).toEqual(['ex-two'])
    expect(await store.list('relay-one', 'chat-new')).toEqual([])
  })

  test('persists the move across a restart', async () => {
    const store = new WorkspaceInstanceChatStore(filePath)
    await seedUnassociatedHistoryAndPendingExchange(store)
    await store.moveExchange('relay-one', 'main', 'chat-new', 'ex-new')

    const reopened = new WorkspaceInstanceChatStore(filePath)

    expect(ids(await reopened.list('relay-one', 'chat-new'))).toEqual(['ex-new', 'ex-new'])
    expect(ids(await reopened.list('relay-one', 'main'))).toEqual(['ex-old', 'ex-old'])
    expect((await reopened.getUnresolvedExchange('relay-one', 'chat-new'))?.state).toBe('pending')
  })
})
