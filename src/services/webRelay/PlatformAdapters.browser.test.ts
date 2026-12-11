import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer, { type Browser, type Page } from 'puppeteer-core'

let browser: Browser | undefined
let page: Page
let temporary: string | undefined

beforeAll(async () => {
  const chrome = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find(candidate => candidate && existsSync(candidate))
  if (!chrome) throw new Error('Chrome executable unavailable for adapter DOM tests')
  temporary = mkdtempSync(join(tmpdir(), 'openmcp-adapter-dom-'))
  const entry = join(temporary, 'entry.ts')
  const source = fileURLToPath(new URL('./PlatformAdapters.ts', import.meta.url))
  const chatxSelectors = fileURLToPath(new URL('../../../chrome-extension/source/pages/content/src/plugins/adapters/chatx.adapter.selectors.ts', import.meta.url))
  const arenaSelectors = fileURLToPath(new URL('../../../chrome-extension/source/pages/content/src/plugins/adapters/arena.adapter.selectors.ts', import.meta.url))
  const useaiSelectors = fileURLToPath(new URL('../../../chrome-extension/source/pages/content/src/plugins/adapters/useai.adapter.selectors.ts', import.meta.url))
  writeFileSync(entry, `import { getAdapter } from ${JSON.stringify(source)};
import { findChatXInsertionPoint } from ${JSON.stringify(chatxSelectors)};
import { findArenaInsertionPoint, isSupportedArenaPath } from ${JSON.stringify(arenaSelectors)};
import { findUseAIInsertionPoint } from ${JSON.stringify(useaiSelectors)};
window.__adapters = {
  chatgpt: getAdapter('chatgpt'),
  chatx: getAdapter('chatx'),
  useai: getAdapter('useai'),
};
window.__findChatXInsertionPoint = findChatXInsertionPoint;
window.__findArenaInsertionPoint = findArenaInsertionPoint;
window.__isSupportedArenaPath = isSupportedArenaPath;
window.__findUseAIInsertionPoint = findUseAIInsertionPoint;`)
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'iife' })
  if (!built.success) throw new Error(built.logs.map(log => log.message).join('\n'))
  browser = await puppeteer.launch({
    executablePath: chrome, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check'],
  })
  page = await browser.newPage()
  await page.addScriptTag({ content: await built.outputs[0]!.text() })
}, 30000)

afterAll(async () => {
  await browser?.close()
  if (temporary) rmSync(temporary, { recursive: true, force: true })
})

async function inspect(html: string, platform = 'chatgpt') {
  return page.evaluate(({ markup, platformId }) => {
    document.body.innerHTML = markup
    const adapter = (window as any).__adapters[platformId]
    return {
      count: document.querySelectorAll(adapter.assistantMessageSelector).length,
      text: Function(`return (${adapter.extractResponse})`)(),
    }
  }, { markup: html, platformId: platform })
}

describe('ChatGPT response DOM compatibility', () => {
  test('reads legacy assistant messages and excludes user messages', async () => {
    expect(await inspect('<div data-message-author-role="user">User request</div><div data-message-author-role="assistant"><div class="markdown">Legacy answer</div></div>'))
      .toEqual({ count: 1, text: 'Legacy answer' })
  })

  test('reads current final-assistant containers without legacy author attributes', async () => {
    expect(await inspect('<div data-talvt-turn-state><h4>You said:</h4><div>User request</div></div><div data-local-conversation-final-assistant><div class="MarkdownRoot-example">Current answer</div></div>'))
      .toEqual({ count: 1, text: 'Current answer' })
  })

  test('counts a nested legacy message only once inside a current container', async () => {
    expect(await inspect('<div data-local-conversation-final-assistant><div data-message-author-role="assistant"><div class="markdown">Nested answer</div></div></div>'))
      .toEqual({ count: 1, text: 'Nested answer' })
  })

  test('recognizes assistant turns identified by data-turn', async () => {
    expect(await inspect(
      '<div data-turn="user">User request</div><div data-turn="assistant"><div class="markdown">Assistant answer</div></div>',
    )).toEqual({ count: 1, text: 'Assistant answer' })
  })

  test('reads ChatGPT assistant containers used by the workspace conversation capture', async () => {
    expect(await inspect(
      '<main><div data-testid="user-message">User request</div>' +
      '<div data-testid="assistant-message"><div class="markdown">Assistant answer</div></div></main>',
    )).toEqual({ count: 1, text: 'Assistant answer' })
    expect(await inspect(
      '<main><div data-testid="user-message">User request</div>' +
      '<div data-test-id="model-response"><div>Model response</div></div></main>',
    )).toEqual({ count: 1, text: 'Model response' })
  })

  test('extracts only the assistant markdown from the current completed turn structure', async () => {
    expect(await inspect(
      '<main><div data-talvt-turn-state="complete">' +
      '<div class="group/user-message"><div data-user-message-bubble="true">User prompt that must not be returned</div></div>' +
      '<div data-content-search-unit-key="fallback-turn-0:1:assistant">' +
      '<div data-markdown-text-style="assistant-message"><p>Assistant response only</p></div>' +
      '</div><div class="turn-action-controls"><button aria-label="Regenerar respuesta"></button></div>' +
      '</div></main>',
    )).toEqual({ count: 1, text: 'Assistant response only' })
  })

  test('returns the latest answer across legacy and current structures', async () => {
    expect(await inspect('<div data-message-author-role="assistant">Previous answer</div><div data-message-author-role="user">Next request</div><div data-local-conversation-final-assistant>Latest answer</div>'))
      .toEqual({ count: 2, text: 'Latest answer' })
  })

  test('does not reuse an older reply when the latest assistant node is empty', async () => {
    expect(await inspect(
      '<div data-message-author-role="assistant">Previous answer</div>' +
      '<div data-local-conversation-final-assistant></div>',
    )).toEqual({ count: 2, text: null })
  })

  test('reads an updated response when ChatGPT reuses the same assistant node', async () => {
    const result = await page.evaluate(() => {
      document.body.innerHTML = '<div data-local-conversation-final-assistant>Previous answer</div>'
      const adapter = (window as any).__adapters.chatgpt
      const beforeCount = document.querySelectorAll(adapter.assistantMessageSelector).length
      const beforeText = Function(`return (${adapter.extractResponse})`)()
      document.querySelector('[data-local-conversation-final-assistant]')!.textContent = 'New answer'
      const afterCount = document.querySelectorAll(adapter.assistantMessageSelector).length
      const afterText = Function(`return (${adapter.extractResponse})`)()
      return { beforeCount, afterCount, beforeText, afterText }
    })

    expect(result).toEqual({
      beforeCount: 1,
      afterCount: 1,
      beforeText: 'Previous answer',
      afterText: 'New answer',
    })
  })

  test('returns no assistant response when only user content exists', async () => {
    expect(await inspect('<div data-message-author-role="user"><pre>Quoted tool call</pre></div>'))
      .toEqual({ count: 0, text: null })
  })
})

describe('ChatX Web Relay DOM compatibility', () => {
  test('inserts text into ChatX prompt and submits through its send button', async () => {
    const result = await page.evaluate(() => {
      document.body.innerHTML = '<div id="inputfielddiv"><textarea id="prompt"></textarea>' +
        '<div><button id="sendchat_btn">Send</button></div></div>'
      const adapter = (window as any).__adapters.chatx
      const prompt = 'ChatX "relay" prompt'
      const inserted = Function(`return (${adapter.insertText.replace(/__PROMPT__/g, JSON.stringify(prompt))})`)()
      const input = document.querySelector<HTMLTextAreaElement>('#prompt')!
      let submitted = false
      document.querySelector('#sendchat_btn')!.addEventListener('click', () => { submitted = true })
      const sent = Function(`return (${adapter.submitForm})`)()
      return { inserted, value: input.value, sent, submitted }
    })
    expect(result).toEqual({
      inserted: true,
      value: 'ChatX "relay" prompt',
      sent: true,
      submitted: true,
    })
  })

  describe('Arena Direct Chat DOM compatibility', () => {
    test('finds the composer by its stable field name and inserts after file actions', async () => {
      const result = await page.evaluate(() => {
        document.body.innerHTML = '<form><textarea name="message" placeholder="Ask anything..."></textarea>' +
          '<div id="actions"><button id="attach" aria-label="Upload image">+</button>' +
          '<button id="send" aria-label="Send prompt">Send</button></div></form>'
        const point = (window as any).__findArenaInsertionPoint()
        return {
          container: point?.container.id ?? null,
          before: point?.insertBefore?.id ?? null,
        }
      })

      expect(result).toEqual({ container: 'actions', before: 'send' })
    })

    test('anchors the compact control before a submit button when no file button exists', async () => {
      const result = await page.evaluate(() => {
        document.body.innerHTML = '<form><textarea name="message" placeholder="Message"></textarea>' +
          '<div id="actions"><button id="submit" type="submit" aria-label="Enviar">Send</button></div></form>'
        const point = (window as any).__findArenaInsertionPoint()
        return {
          container: point?.container.id ?? null,
          before: point?.insertBefore?.id ?? null,
        }
      })

      expect(result).toEqual({ container: 'actions', before: 'submit' })
    })

    test('supports saved conversations but excludes Arena Battle routes', async () => {
      const result = await page.evaluate(() => {
        const isSupported = (window as any).__isSupportedArenaPath
        return [
          '/text/direct',
          '/c/conversation-id',
          '/battle',
          '/side-by-side',
        ].map(pathname => ({ pathname, supported: isSupported(pathname) }))
      })

      expect(result).toEqual([
        { pathname: '/text/direct', supported: true },
        { pathname: '/c/conversation-id', supported: true },
        { pathname: '/battle', supported: false },
        { pathname: '/side-by-side', supported: false },
      ])
    })
  })

  test('finds the compact-control insertion point next to ChatX send', async () => {
    const result = await page.evaluate(() => {
      document.body.innerHTML = '<div id="inputfielddiv"><textarea id="prompt"></textarea>' +
        '<div class="inputmodel"><button id="sendchat_btn">Send</button></div></div>'
      const point = (window as any).__findChatXInsertionPoint()
      return {
        container: point?.container.className,
        after: (point?.insertAfter as HTMLElement | undefined)?.id,
      }
    })
    expect(result).toEqual({ container: 'inputmodel', after: 'sendchat_btn' })
  })

  test('places the Use AI compact control beside the send action within its composer', async () => {
    const result = await page.evaluate(() => {
      document.body.innerHTML = '<form><textarea placeholder="Ask anything"></textarea>' +
        '<div id="actions"><button id="attach" type="button">Attach</button>' +
        '<button id="send" aria-label="Send message">Send</button></div></form>'
      const point = (window as any).__findUseAIInsertionPoint()
      return {
        container: point?.container.id ?? null,
        before: (point?.insertBefore as HTMLElement | null)?.id ?? null,
      }
    })
    expect(result).toEqual({ container: 'actions', before: 'send' })
  })

  test('keeps the Use AI compact control inside a non-form composer when no send action is rendered yet', async () => {
    const result = await page.evaluate(() => {
      document.body.innerHTML = '<div data-testid="chat-composer"><textarea placeholder="Ask anything"></textarea></div>'
      const point = (window as any).__findUseAIInsertionPoint()
      return {
        container: point?.container.getAttribute('data-testid') ?? null,
        before: point?.insertBefore ?? null,
      }
    })
    expect(result).toEqual({ container: 'chat-composer', before: null })
  })

  test('anchors the Use AI control beside its real chat-input and send controls without a form wrapper', async () => {
    const result = await page.evaluate(() => {
      document.body.innerHTML = '<textarea id="sidebar-search" placeholder="Ask anything"></textarea>' +
        '<div style="display:flex;flex-direction:column">' +
        '<div style="display:flex"><div><textarea data-testid="chat-input-textarea" ' +
        'placeholder="Pregúntale lo que quieras a Use AI…"></textarea></div></div>' +
        '<div style="display:flex"><div id="send-actions" style="display:flex">' +
        '<button id="send" data-testid="send-button" aria-label="Enviar mensaje">Send</button>' +
        '</div></div></div>'
      const point = (window as any).__findUseAIInsertionPoint()
      return {
        container: point?.container.id ?? null,
        before: (point?.insertBefore as HTMLElement | null)?.id ?? null,
      }
    })

    expect(result).toEqual({ container: 'send-actions', before: 'send' })
  })

  test('sends through Use AI stable controls and ignores a similarly labeled button outside the composer', async () => {
    const result = await page.evaluate(() => {
      document.body.innerHTML = '<button id="outside" aria-label="Enviar mensaje" ' +
        'style="width:32px;height:32px">Other</button>' +
        '<div style="display:flex;flex-direction:column;width:500px">' +
        '<textarea data-testid="chat-input-textarea" placeholder="Pregúntale lo que quieras a Use AI…" ' +
        'style="width:400px;height:40px"></textarea>' +
        '<div><button id="send" data-testid="send-button" aria-label="Enviar mensaje" ' +
        'style="width:32px;height:32px">Send</button></div></div>'
      const adapter = (window as any).__adapters.useai
      let outsideClicked = false
      let sendClicked = false
      document.querySelector('#outside')!.addEventListener('click', () => { outsideClicked = true })
      document.querySelector('#send')!.addEventListener('click', () => { sendClicked = true })
      const prompt = 'Use AI stable composer smoke test'
      const inserted = Function(
        `return (${adapter.insertText.replace(/__PROMPT__/g, JSON.stringify(prompt))})`,
      )()
      const submitted = Function(`return (${adapter.submitForm})`)()
      return {
        inserted,
        value: document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input-textarea"]')!.value,
        submitted,
        outsideClicked,
        sendClicked,
      }
    })

    expect(result).toEqual({
      inserted: true,
      value: 'Use AI stable composer smoke test',
      submitted: true,
      outsideClicked: false,
      sendClicked: true,
    })
  })

  test('does not use a page-level send button when the Use AI composer has no send action', async () => {
    const result = await page.evaluate(() => {
      document.body.innerHTML = '<button id="outside" aria-label="Enviar mensaje" ' +
        'style="width:32px;height:32px">Other</button>' +
        '<textarea data-testid="chat-input-textarea" placeholder="Pregúntale lo que quieras a Use AI…" ' +
        'style="width:400px;height:40px"></textarea>'
      const adapter = (window as any).__adapters.useai
      let outsideClicked = false
      document.querySelector('#outside')!.addEventListener('click', () => { outsideClicked = true })
      const submitted = Function(`return (${adapter.submitForm})`)()
      return { submitted, outsideClicked }
    })

    expect(result).toEqual({ submitted: false, outsideClicked: false })
  })

  test('reads only rendered assistant answer containers and ignores user turns', async () => {
    expect(await inspect(
      '<div id="chat_conversation"><div class="lasthumanchat"><p>User question</p>' +
      '<div id="chat_content"><div class="chatanswer"></div><div id="conversionsdiv">' +
      '<div class="markdown">Assistant answer</div></div></div></div></div>',
      'chatx',
    )).toEqual({ count: 1, text: 'Assistant answer' })
    expect(await inspect(
      '<div id="chat_conversation"><div class="lasthumanchat"><p>User-only content</p></div></div>',
      'chatx',
    )).toEqual({ count: 0, text: null })
  })

  test('detects ChatX generation indicators only while visible', async () => {
    const result = await page.evaluate(() => {
      document.body.innerHTML = '<div id="typing" style="display:none">Thinking</div>'
      const adapter = (window as any).__adapters.chatx
      const hidden = Function(`return (${adapter.isGenerating})`)()
      document.querySelector('#typing')!.setAttribute('style', 'display:block')
      const visible = Function(`return (${adapter.isGenerating})`)()
      return { hidden, visible }
    })
    expect(result).toEqual({ hidden: false, visible: true })
  })
})
