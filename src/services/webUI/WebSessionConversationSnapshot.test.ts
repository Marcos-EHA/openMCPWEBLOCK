import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getWebConversationIdFromUrl } from '../webRelay/WebRelayProvider.js'
import { ARENA_CONVERSATION_EXTRACTOR, SIDEBAR_CONVERSATIONS_EXTRACTOR } from './ArenaConversationExtractor.js'
import {
  buildRecognizedConversations,
  getPersistedSnapshots,
  persistSnapshotWithTabs,
} from './WebSessionContextAggregator.js'
import {
  captureWebConversationSnapshot,
  resolveSnapshotConversation,
  USEAI_CONVERSATION_EXTRACTOR,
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

  test('Use AI extractor captures only explicitly role-marked chat messages', () => {
    const makeMessage = (role: string, text: string, testId: string, className = '') => ({
      className,
      innerText: text,
      getAttribute: (name: string) => {
        if (name === 'data-role') return role
        if (name === 'data-testid') return testId
        return null
      },
    })
    const candidates = [
      makeMessage('user', 'Question from user', 'user-message'),
      makeMessage('assistant', 'Answer from Use AI', 'assistant-message'),
      makeMessage('', 'Question from camel-case class', '', 'userMessage'),
      makeMessage('', 'Navigation text must be ignored', 'navigation'),
    ]
    const main = { querySelectorAll: () => candidates }
    const documentMock = {
      querySelector: (selector: string) => selector === 'main' ? main : null,
      body: main,
    }
    const extracted = JSON.parse(
      new Function('document', `return ${USEAI_CONVERSATION_EXTRACTOR}`)(documentMock) as string,
    )

    expect(extracted).toEqual([
      { role: 'user', text: 'Question from user' },
      { role: 'assistant', text: 'Answer from Use AI' },
      { role: 'user', text: 'Question from camel-case class' },
    ])
  })

  test('Use AI snapshot recovery stays within the requested conversation and rejects unknown identity', () => {
    const snapshot = (conversationUrl: string, text: string): ConversationSnapshot => ({
      sourceId: 'useai-relay',
      platformId: 'useai',
      conversationUrl,
      messages: [{ role: 'assistant', text }],
      capturedAt: '2026-10-20T00:00:00.000Z',
      pageTitle: 'Use AI',
      truncated: false,
    })
    const snapshots = [
      snapshot('https://use.ai/es/chat/useai-chat-a', 'Answer for chat A'),
      snapshot('https://use.ai/es/chat/useai-chat-b', 'Answer for chat B'),
    ]

    expect(resolveSnapshotConversation(
      snapshots,
      'useai',
      getWebConversationIdFromUrl,
      'useai-chat-b',
    ).match?.tab.messages[0]?.text).toBe('Answer for chat B')
    expect(resolveSnapshotConversation(
      [
        snapshot('https://use.ai/es', 'Unidentified chat one'),
        snapshot('https://use.ai/es?source=other', 'Unidentified chat two'),
      ],
      'useai',
      getWebConversationIdFromUrl,
      'new',
    ).ambiguous).toBe(true)
  })

  test('extracts Arena conversation IDs from /c/ and /chat/ routes', () => {
    expect(getWebConversationIdFromUrl('arena', 'https://arena.ai/c/01a19f96-b51e-7597-be8f-906e14e71461'))
      .toBe('01a19f96-b51e-7597-be8f-906e14e71461')
    expect(getWebConversationIdFromUrl('arena', 'https://lmarena.ai/chat/abc12345-def6'))
      .toBe('abc12345-def6')
    expect(getWebConversationIdFromUrl('arena', 'https://arena.ai/')).toBe('main')
  })

  test('ARENA_CONVERSATION_EXTRACTOR reverses flex-col-reverse transcript turns chronologically', () => {
    const makeProse = (innerText: string) => ({
      nodeType: 1,
      innerText,
      querySelector: () => null,
      querySelectorAll: () => [],
    })
    const newestAssistantTurn = {
      nodeType: 1,
      className: 'mx-auto max-w-[800px] w-full',
      innerText: 'Respuesta más reciente',
      querySelector: (sel: string) => sel === '.prose' ? makeProse('Respuesta más reciente') : null,
      querySelectorAll: (sel: string) => sel === '.bg-surface-primary' ? [{
        querySelector: (cardSel: string) => {
          if (cardSel === '.prose') return makeProse('Respuesta más reciente')
          if (cardSel.includes('span')) return { innerText: 'gemini-2.5-pro' }
          return null
        },
      }] : [],
    }
    const newestUserTurn = {
      nodeType: 1,
      className: 'mx-auto max-w-[800px] flex w-full justify-end',
      innerText: 'Segundo prompt del usuario',
      querySelector: (sel: string) => {
        if (sel === '.bg-surface-raised') {
          return { innerText: 'Segundo prompt del usuario', querySelector: () => makeProse('Segundo prompt del usuario') }
        }
        if (sel === '.prose') return makeProse('Segundo prompt del usuario')
        return null
      },
      querySelectorAll: () => [],
    }
    const oldestAssistantTurn = {
      nodeType: 1,
      className: 'mx-auto max-w-[800px] w-full',
      innerText: 'Primera respuesta',
      querySelector: (sel: string) => sel === '.prose' ? makeProse('Primera respuesta') : null,
      querySelectorAll: (sel: string) => sel === '.bg-surface-primary' ? [
        {
          querySelector: (cardSel: string) => {
            if (cardSel === '.prose') return makeProse('Respuesta Modelo A')
            if (cardSel.includes('span')) return { innerText: 'claude-3-7-sonnet' }
            return null
          },
        },
        {
          querySelector: (cardSel: string) => {
            if (cardSel === '.prose') return makeProse('Respuesta Modelo B')
            if (cardSel.includes('span')) return { innerText: 'gpt-4o' }
            return null
          },
        },
      ] : [],
    }
    const oldestUserTurn = {
      nodeType: 1,
      className: 'mx-auto max-w-[800px] flex w-full justify-end',
      innerText: 'Primer prompt del usuario',
      querySelector: (sel: string) => {
        if (sel === '.bg-surface-raised') {
          return { innerText: 'Primer prompt del usuario', querySelector: () => makeProse('Primer prompt del usuario') }
        }
        return null
      },
      querySelectorAll: () => [],
    }
    const spacer = { nodeType: 1, className: 'h-0', querySelector: () => null, querySelectorAll: () => [] }
    // In Arena flex-col-reverse DOM: children[0] is spacer, children[1] is newest, last is oldest
    const mockDoc = {
      querySelector: (sel: string) => sel === 'ol[data-perf-target="transcript"]'
        ? { children: [spacer, newestAssistantTurn, newestUserTurn, oldestAssistantTurn, oldestUserTurn] }
        : null,
      querySelectorAll: () => [],
    }
    const extracted = JSON.parse(new Function('document', `return ${ARENA_CONVERSATION_EXTRACTOR}`)(mockDoc))
    expect(extracted).toEqual([
      { role: 'user', text: 'Primer prompt del usuario' },
      { role: 'assistant', text: '[claude-3-7-sonnet] Respuesta Modelo A\n\n---\n\n[gpt-4o] Respuesta Modelo B' },
      { role: 'user', text: 'Segundo prompt del usuario' },
      { role: 'assistant', text: 'Respuesta más reciente' },
    ])
  })

  test('SIDEBAR_CONVERSATIONS_EXTRACTOR discovers sidebar sessions and ignores transcript links', () => {
    const makeLink = (href: string, title: string, active: boolean, insideTranscript = false) => ({
      innerText: title,
      getAttribute: (attr: string) => {
        if (attr === 'href') return href
        if (attr === 'data-active') return active ? 'true' : 'false'
        return null
      },
      closest: (sel: string) => {
        if (sel === 'li') return { innerText: title, getAttribute: () => active ? 'true' : 'false' }
        if (insideTranscript && sel.includes('transcript')) return {}
        return null
      },
    })
    const mockDoc = {
      querySelectorAll: () => [
        makeLink('/c/01a19f96-b51e-7597-be8f-906e14e71461', 'Auditoría de seguridad MCP', true),
        makeLink('/c/01a19ea4-20a3-7754-b82e-7a43fffda5df', 'Diseño de arquitectura', false),
        makeLink('/c/99999999-9999-9999-9999-999999999999', 'Enlace citado dentro del chat', false, true),
      ],
    }
    const mockLocation = { origin: 'https://arena.ai', pathname: '/c/01a19f96-b51e-7597-be8f-906e14e71461' }
    const discovered = JSON.parse(
      new Function('document', 'location', `return ${SIDEBAR_CONVERSATIONS_EXTRACTOR}`)(mockDoc, mockLocation),
    )
    expect(discovered).toEqual([
      {
        conversationId: '01a19f96-b51e-7597-be8f-906e14e71461',
        conversationUrl: 'https://arena.ai/c/01a19f96-b51e-7597-be8f-906e14e71461',
        title: 'Auditoría de seguridad MCP',
        active: true,
      },
      {
        conversationId: '01a19ea4-20a3-7754-b82e-7a43fffda5df',
        conversationUrl: 'https://arena.ai/c/01a19ea4-20a3-7754-b82e-7a43fffda5df',
        title: 'Diseño de arquitectura',
        active: false,
      },
    ])
  })

  test('persists discovered sidebar conversations and builds unified recognizedConversations catalog', async () => {
    const previousLocalAppData = process.env.LOCALAPPDATA
    const directory = await mkdtemp(join(tmpdir(), 'workspace-recognized-convs-'))
    process.env.LOCALAPPDATA = directory
    const sourceId = `arena-${crypto.randomUUID()}`
    try {
      persistSnapshotWithTabs({
        sourceId,
        platformId: 'arena',
        conversationUrl: 'https://arena.ai/c/01a19f96-b51e-7597-be8f-906e14e71461',
        messages: [
          { role: 'user', text: 'Analiza el flujo de instancias' },
          { role: 'assistant', text: 'Aquí tienes el diagnóstico completo.' },
        ],
        capturedAt: '2026-11-05T10:00:00.000Z',
        pageTitle: 'Auditoría de instancias Arena',
        truncated: false,
        discoveredConversations: [
          {
            conversationId: '01a19f96-b51e-7597-be8f-906e14e71461',
            conversationUrl: 'https://arena.ai/c/01a19f96-b51e-7597-be8f-906e14e71461',
            title: 'Auditoría de instancias Arena',
            active: true,
          },
          {
            conversationId: '01a19ea4-20a3-7754-b82e-7a43fffda5df',
            conversationUrl: 'https://arena.ai/c/01a19ea4-20a3-7754-b82e-7a43fffda5df',
            title: 'Plan de migración WebUI',
            active: false,
          },
        ],
        tabs: [
          {
            tabUrl: 'https://arena.ai/c/01a19f96-b51e-7597-be8f-906e14e71461',
            tabTitle: 'Auditoría de instancias Arena',
            messages: [
              { role: 'user', text: 'Analiza el flujo de instancias' },
              { role: 'assistant', text: 'Aquí tienes el diagnóstico completo.' },
            ],
          },
        ],
      })

      const persisted = getPersistedSnapshots(sourceId)
      expect(persisted).toHaveLength(1)
      expect(persisted[0]?.discoveredConversations).toHaveLength(2)

      const recognized = buildRecognizedConversations({
        platformId: 'arena',
        getConversationIdFromUrl: getWebConversationIdFromUrl,
        activeConversationId: '01a19f96-b51e-7597-be8f-906e14e71461',
        selectedConversationId: '01a19ea4-20a3-7754-b82e-7a43fffda5df',
        persistedSnapshots: persisted,
      })

      expect(recognized).toHaveLength(2)
      const activeConv = recognized.find(c => c.conversationId === '01a19f96-b51e-7597-be8f-906e14e71461')
      const sidebarConv = recognized.find(c => c.conversationId === '01a19ea4-20a3-7754-b82e-7a43fffda5df')
      expect(activeConv?.activeInBrowser).toBe(true)
      expect(activeConv?.hasCapturedMessages).toBe(true)
      expect(activeConv?.capturedMessageCount).toBe(2)
      expect(activeConv?.title).toBe('Auditoría de instancias Arena')
      expect(sidebarConv?.selected).toBe(true)
      expect(sidebarConv?.hasCapturedMessages).toBe(false)
      expect(sidebarConv?.source).toBe('sidebar-only')
      expect(sidebarConv?.title).toBe('Plan de migración WebUI')
    } finally {
      if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = previousLocalAppData
      await rm(directory, { recursive: true, force: true })
    }
  })
})
