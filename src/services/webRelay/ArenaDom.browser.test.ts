/**
 * Arena relay scripts against a real DOM (headless Chrome, like PlatformAdapters.browser.test.ts):
 *  - prompt delivery into the TipTap/ProseMirror composer Arena renders today, and the guards around it,
 *  - the Send / Stop buttons, the transcript rows and the "generating" signal,
 *  - the composer-ready probe, and agreement between the relay's composer lookup (ArenaDom.ts) and the extension's
 *    (arena.adapter.selectors.ts) on the same pages.
 *
 * The fixtures follow arena.ai/c/<id> as inspected in a live session (2026-11-20). The editor is a plain contenteditable
 * div; ProseMirror's habit of refusing a change made behind its back is emulated with a MutationObserver
 * (behavior 'revert' restores the old DOM, 'rewrite' replaces it with other content).
 *
 * Run: bun test src/services/webRelay/ArenaDom.browser.test.ts   (needs Chrome; CHROME_PATH overrides the lookup)
 */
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
  if (!chrome) throw new Error('Chrome executable unavailable for Arena DOM tests')
  temporary = mkdtempSync(join(tmpdir(), 'openmcp-arena-dom-'))
  const entry = join(temporary, 'entry.ts')
  const adapters = fileURLToPath(new URL('./PlatformAdapters.ts', import.meta.url))
  const arenaDom = fileURLToPath(new URL('./ArenaDom.ts', import.meta.url))
  const extensionSelectors = fileURLToPath(new URL('../../../chrome-extension/source/pages/content/src/plugins/adapters/arena.adapter.selectors.ts', import.meta.url))
  writeFileSync(entry, `import { buildInsertScript, getAdapter } from ${JSON.stringify(adapters)};
import { ARENA_COMPOSER_CHECK_EXPRESSION, ARENA_FIND_COMPOSER_EXPRESSION } from ${JSON.stringify(arenaDom)};
import { findArenaInput } from ${JSON.stringify(extensionSelectors)};
window.__arena = {
  adapter: getAdapter('arena'),
  buildInsertScript,
  composerCheck: ARENA_COMPOSER_CHECK_EXPRESSION,
  findComposer: ARENA_FIND_COMPOSER_EXPRESSION,
  findArenaInput,
};`)
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'iife' })
  if (!built.success) throw new Error(built.logs.map(log => log.message).join('\n'))
  browser = await puppeteer.launch({
    executablePath: chrome, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check'],
  })
  page = await browser.newPage()
  await page.bringToFront()
  await page.addScriptTag({ content: await built.outputs[0]!.text() })
}, 30000)

afterAll(async () => {
  await browser?.close()
  if (temporary) rmSync(temporary, { recursive: true, force: true })
})

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SIZE = 'width:32px;height:32px'
const ADD_FILES = `<button type="button" aria-label="Add files" style="${SIZE}">+</button>`
const MODE = `<button type="button" aria-label="Mode" style="${SIZE}">Chat</button>`
const SEND = `<button id="send" type="submit" aria-label="Send message" style="${SIZE}">&gt;</button>`
const SEND_DISABLED = `<button id="send" type="submit" aria-label="Send message" disabled style="${SIZE}">&gt;</button>`
/** While a reply streams, the Send button is replaced by this one: a square icon, no arrow. */
const STOP = `<button id="stop" type="button" aria-label="Stop generation" style="${SIZE}">` +
  '<svg width="12" height="12"><rect width="10" height="10"></rect></svg></button>'
/** The extension's compact control, injected into the composer form. */
const MCP_CONTROL = `<div id="mcp-popover-container"><button id="mcp-send" type="submit" aria-label="Send to MCP" style="${SIZE}">m</button></div>`
const EMPTY_PARAGRAPH = '<p class="is-empty is-editor-empty" data-placeholder="Ask anything…"><br class="ProseMirror-trailingBreak"></p>'

interface EditorOptions {
  id?: string
  attrs?: string
  content?: string
  className?: string
}

const editor = ({
  id = 'editor',
  attrs = 'contenteditable="true" aria-disabled="false"',
  content = EMPTY_PARAGRAPH,
  className = 'tiptap ProseMirror prose',
}: EditorOptions = {}) =>
  `<div id="${id}" class="${className}" ${attrs} style="width:600px;min-height:32px">${content}</div>`

const form = (inner: string, id = 'composer') => `<form id="${id}" style="width:700px">${inner}</form>`
const composer = (options: EditorOptions = {}, buttons = ADD_FILES + MODE + SEND) =>
  form(`<div>${editor(options)}</div><div>${buttons}</div>`)

const userRow = (text: string) =>
  `<div class="mx-auto flex w-full justify-end"><div class="bg-surface-raised"><div class="prose">${text}</div></div></div>`
const assistantRow = (html: string) =>
  `<div class="mx-auto w-full">${html}<button type="button" aria-label="Like this response">+</button></div>`
const reply = (text: string) => assistantRow(`<div class="prose">${text}</div>`)
/** `rows` in document order. Arena lays the list out column-reverse, so there the first row is the newest. */
const transcript = (rows: string[], direction = 'column-reverse') =>
  `<ol data-perf-target="transcript" class="flex justify-end" style="display:flex;flex-direction:${direction}">` +
  `<div class="h-0"></div>${rows.join('')}</ol>`

// ─── Page helpers ────────────────────────────────────────────────────────────

type EditorBehavior = 'keep' | 'revert' | 'rewrite'

/** Runs the relay's insertText script (awaiting its Promise, as WebRelayProvider does) and reads the editor back. */
const insert = (markup: string, prompt: string, behavior: EditorBehavior = 'keep') =>
  page.evaluate(async (markup: string, prompt: string, behavior: string) => {
    document.body.innerHTML = markup
    const arena = (window as any).__arena
    const target = document.getElementById('editor')
    if (target && behavior !== 'keep') {
      const snapshot = target.innerHTML
      const guard = new MutationObserver(() => {
        guard.disconnect()
        if (behavior === 'revert') {
          target.innerHTML = snapshot
        } else {
          const other = document.createElement('p')
          other.textContent = 'something else'
          target.replaceChildren(other)
        }
      })
      guard.observe(target, { childList: true, subtree: true, characterData: true })
    }
    let mutations = 0
    const watcher = new MutationObserver(records => { mutations += records.length })
    if (target) watcher.observe(target, { childList: true, subtree: true, characterData: true, attributes: true })
    // Which editing commands ran: the DOM write must not need execCommand, and the fallback must use it exactly once.
    const execCalls: string[] = []
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: (command: string, showUi?: boolean, value?: string) => {
        execCalls.push(command)
        return Document.prototype.execCommand.call(document, command, showUi, value)
      },
    })
    const startedAt = performance.now()
    const returned = await Function(`return (${arena.buildInsertScript(arena.adapter, prompt)})`)()
    const ms = Math.round(performance.now() - startedAt)
    await new Promise(resolve => setTimeout(resolve, 30))
    watcher.disconnect()
    delete (document as any).execCommand
    return {
      returned,
      ms,
      mutations,
      execCalls,
      blocks: target ? Array.from(target.children, child => child.textContent) : null,
    }
  }, markup, prompt, behavior)

/** Runs the relay's submitForm script; every button reports its click instead of acting on it. */
const submit = (markup: string) =>
  page.evaluate((markup: string) => {
    document.body.innerHTML = markup
    const clicked: string[] = []
    document.querySelectorAll('button').forEach(candidate => {
      candidate.addEventListener('click', event => {
        event.preventDefault()
        clicked.push(candidate.id || candidate.getAttribute('aria-label') || 'button')
      })
    })
    const arena = (window as any).__arena
    const returned = Function(`return (${arena.adapter.submitForm})`)()
    return { returned, clicked }
  }, markup)

const readTranscript = (markup: string) =>
  page.evaluate((markup: string) => {
    document.body.innerHTML = markup
    const adapter = (window as any).__arena.adapter
    return {
      count: document.querySelectorAll(adapter.assistantMessageSelector).length,
      text: Function(`return (${adapter.extractResponse})`)(),
      generating: Function(`return (${adapter.isGenerating})`)(),
    }
  }, markup)

const probe = (markup: string, location: { hostname: string; pathname: string }) =>
  page.evaluate((markup: string, location: { hostname: string; pathname: string }) => {
    document.body.innerHTML = markup
    const expression = (window as any).__arena.composerCheck
    return Function('location', `return (${expression})`)(location)
  }, markup, location)

// ─── insertText ──────────────────────────────────────────────────────────────

describe('Arena relay insertText into the TipTap composer', () => {
  test('writes one paragraph per line and keeps blank lines, indentation, tabs and Unicode', async () => {
    const lines = ['{', '  "a": 1,', '', '\ttabbed', 'trailing  ', '', '', 'unicode: ñ á 日本語 😀', '<invoke name="x">&amp;</invoke>']
    const result = await insert(composer(), lines.join('\n'))

    expect(result.returned).toBe(true)
    expect(result.blocks).toEqual(lines)
    expect(result.execCalls).toEqual([])
  })

  test('turns CRLF line endings into one paragraph per line', async () => {
    const result = await insert(composer(), 'a\r\nb\r\n\r\nc')

    expect(result.returned).toBe(true)
    expect(result.blocks).toEqual(['a', 'b', '', 'c'])
  })

  test('appends after what the user already typed, separated by a blank line', async () => {
    const result = await insert(composer({ content: '<p>draft</p>' }), 'first\nsecond')

    expect(result.returned).toBe(true)
    expect(result.blocks).toEqual(['draft', '', 'first', 'second'])
  })

  test('inserts a long text in one write instead of one slow editing command per line', async () => {
    const lines = Array.from({ length: 2000 }, (_, index) => `line ${index} ${'x'.repeat(80)}`)
    const result = await insert(composer(), lines.join('\n'))

    expect(result.returned).toBe(true)
    expect(result.blocks).toEqual(lines)
    // execCommand('insertText') takes ~4 s for 400 lines in the real editor; the DOM write takes well under a second.
    expect(result.ms).toBeLessThan(5000)
  }, 30000)

  test('refuses whitespace-only text without touching the composer: ProseMirror would read it as Enter and send', async () => {
    for (const text of ['', ' ', '\n', ' \n\t \r\n']) {
      const result = await insert(composer(), text)

      expect(result.returned).toBe(false)
      expect(result.blocks).toEqual([''])
      expect(result.mutations).toBe(0)
      expect(result.execCalls).toEqual([])
    }
  })

  test('returns false when the composer is locked or missing', async () => {
    expect((await insert(composer({ attrs: 'contenteditable="true" aria-disabled="true"' }), 'text')).returned).toBe(false)
    expect((await insert(composer({ attrs: 'contenteditable="false"' }), 'text')).returned).toBe(false)
    expect((await insert('<div>no composer here</div>', 'text')).returned).toBe(false)
  })

  test('falls back to the insertText command when the editor reverts a DOM write', async () => {
    const result = await insert(composer(), 'A\nB', 'revert')

    expect(result.returned).toBe(true)
    expect(result.blocks).toEqual(['A', 'B'])
    expect(result.execCalls).toEqual(['insertText'])
  })

  test('keeps the blank-line separator in the insertText fallback', async () => {
    const result = await insert(composer({ content: '<p>draft</p>' }), 'A\nB', 'revert')

    expect(result.returned).toBe(true)
    expect(result.blocks).toEqual(['draft', '', 'A', 'B'])
    expect(result.execCalls).toEqual(['insertText'])
  })

  test('does not insert a second time when the editor rewrites the DOM write', async () => {
    const result = await insert(composer(), 'A\nB', 'rewrite')

    expect(result.returned).toBe(false)
    expect(result.blocks).toEqual(['something else'])
    expect(result.execCalls).toEqual([])
  })
})

// ─── submitForm ──────────────────────────────────────────────────────────────

describe('Arena relay submitForm', () => {
  test('clicks the enabled Send button of the composer form', async () => {
    expect(await submit(composer())).toEqual({ returned: true, clicked: ['send'] })
  })

  test('does not click the Stop generation button while a reply streams', async () => {
    expect(await submit(composer({}, ADD_FILES + MODE + STOP))).toEqual({ returned: false, clicked: [] })
  })

  test('does not click a disabled Send button', async () => {
    expect(await submit(composer({}, ADD_FILES + MODE + SEND_DISABLED))).toEqual({ returned: false, clicked: [] })
  })

  test('does not click a send-like button of the MCP control', async () => {
    expect(await submit(composer({}, ADD_FILES + MCP_CONTROL + MODE))).toEqual({ returned: false, clicked: [] })
    expect(await submit(composer({}, ADD_FILES + MCP_CONTROL + MODE + SEND))).toEqual({ returned: true, clicked: ['send'] })
  })

  test('ignores a send-like button outside the composer form', async () => {
    const outside = `<button id="outside" type="button" aria-label="Send feedback" style="${SIZE}">!</button>`

    expect(await submit(outside + composer({}, ADD_FILES + MODE))).toEqual({ returned: false, clicked: [] })
  })

  test('returns false when there is no composer', async () => {
    expect(await submit(`<button id="outside" type="submit" aria-label="Send message" style="${SIZE}">!</button>`))
      .toEqual({ returned: false, clicked: [] })
  })
})

// ─── Transcript and generation signal ────────────────────────────────────────

describe('Arena relay transcript', () => {
  test('counts only assistant rows and reads the newest first while the list is column-reverse', async () => {
    const result = await readTranscript(transcript([
      reply('Newest answer'), userRow('Question 2'), reply('Older answer'), userRow('Question 1'),
    ]))

    expect(result).toEqual({ count: 2, text: 'Newest answer', generating: false })
  })

  test('reads the last row when the list is laid out top to bottom', async () => {
    const result = await readTranscript(transcript([
      userRow('Question 1'), reply('Older answer'), userRow('Question 2'), reply('Newest answer'),
    ], 'column'))

    expect(result).toEqual({ count: 2, text: 'Newest answer', generating: false })
  })

  test('does not count a reply row that has no text yet; the previous reply stays the latest', async () => {
    const result = await readTranscript(transcript([
      assistantRow('<div class="skeleton"></div>'), userRow('Question 2'), reply('Older answer'), userRow('Question 1'),
    ]))

    expect(result).toEqual({ count: 1, text: 'Older answer', generating: false })
  })

  test('joins the top-level text blocks of a reply and does not repeat nested ones', async () => {
    const result = await readTranscript(transcript([
      assistantRow('<div class="prose">Part one<div class="prose">nested</div></div><div class="prose">Part two</div>'),
      userRow('Question'),
    ]))

    expect(result.text).toBe('Part one\nnested\n\nPart two')
  })

  test('returns no reply when there are only user rows, or no transcript at all', async () => {
    expect(await readTranscript(transcript([userRow('Question')]))).toEqual({ count: 0, text: null, generating: false })
    expect(await readTranscript('<div>nothing</div>')).toEqual({ count: 0, text: null, generating: false })
  })

  test('reports generation only while the Stop generation button exists', async () => {
    const idle = await readTranscript(composer({}, ADD_FILES + MODE + SEND))
    const streaming = await readTranscript(composer({}, ADD_FILES + MODE + STOP))

    expect(idle.generating).toBe(false)
    expect(streaming.generating).toBe(true)
  })
})

// ─── Composer-ready probe ────────────────────────────────────────────────────

describe('Arena composer-ready probe', () => {
  test('is true on a Direct Chat route with a usable composer', async () => {
    for (const pathname of ['/c/01a1faa7-8995-7037-a3a6-cffefd3bd2f6', '/text/direct', '/text/direct/']) {
      expect(await probe(composer(), { hostname: 'arena.ai', pathname })).toBe(true)
    }
  })

  test('is false on other routes, other hosts, a locked composer, or no composer', async () => {
    expect(await probe(composer(), { hostname: 'arena.ai', pathname: '/battle' })).toBe(false)
    expect(await probe(composer(), { hostname: 'arena.ai', pathname: '/c/abc/extra' })).toBe(false)
    expect(await probe(composer(), { hostname: 'arena.ai.attacker.example', pathname: '/c/abc' })).toBe(false)
    expect(await probe(composer({ attrs: 'contenteditable="true" aria-disabled="true"' }), { hostname: 'arena.ai', pathname: '/c/abc' })).toBe(false)
    expect(await probe('<div>no composer</div>', { hostname: 'arena.ai', pathname: '/c/abc' })).toBe(false)
  })
})

// ─── The relay and the extension must find the same composer ─────────────────

const messageEditorForm = form(`<div>${editor({ id: 'message-editor', content: '<p>an old message</p>' })}</div>`, 'edit-form')
const hiddenCaptcha = '<textarea name="g-recaptcha-response" style="display:none"></textarea>'
const textareaStyle = 'width:300px;height:40px'

const composerPages: Array<[name: string, markup: string, expected: string | null]> = [
  ['a lone TipTap editor with its form controls', composer(), 'editor'],
  ['a lone TipTap editor in a form that shows no buttons yet', form(`<div>${editor()}</div>`), 'editor'],
  ['the hidden reCAPTCHA textarea next to the editor', hiddenCaptcha + composer(), 'editor'],
  ['a message editor before the composer', messageEditorForm + composer(), 'editor'],
  ['a message editor after the composer', composer() + messageEditorForm, 'editor'],
  ['two editors and no composer controls anywhere', messageEditorForm + form(`<div>${editor()}</div>`, 'other-form'), null],
  ['a locked composer next to a message editor', messageEditorForm + composer({ attrs: 'contenteditable="true" aria-disabled="true"' }), null],
  ['an editor outside any form', editor(), null],
  ['a named textarea composer', form(`<textarea id="prompt-box" name="message" style="${textareaStyle}"></textarea><div>${SEND}</div>`), 'prompt-box'],
  ['a disabled named textarea while an editor exists', form(`<textarea id="locked-box" name="message" disabled style="${textareaStyle}"></textarea>`, 'old-form') + composer(), null],
  ['a renamed textarea whose form can send', form(`<textarea id="renamed" name="prompt" style="${textareaStyle}"></textarea><div>${SEND}</div>`), 'renamed'],
  ['a renamed textarea in a form with no composer controls', form(`<textarea id="other" name="comment" style="${textareaStyle}"></textarea>`), null],
  ['an editor that lost its ProseMirror class but kept the attach button', form(`<div>${editor({ id: 'plain', className: 'editor' })}</div><div>${ADD_FILES}</div>`), 'plain'],
]

describe('Arena composer lookup: relay (ArenaDom.ts) and extension (arena.adapter.selectors.ts)', () => {
  for (const [name, markup, expected] of composerPages) {
    test(`both pick ${expected ?? 'nothing'} for ${name}`, async () => {
      const picked = await page.evaluate((markup: string) => {
        document.body.innerHTML = markup
        const arena = (window as any).__arena
        const relay = Function(`return (${arena.findComposer})`)()
        const extension = arena.findArenaInput(document)
        const describe = (element: Element | null | undefined) => (element ? element.id || element.tagName : null)
        return { relay: describe(relay), extension: describe(extension) ?? null }
      }, markup)

      expect(picked).toEqual({ relay: expected, extension: expected })
    })
  }
})
