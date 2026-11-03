import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import puppeteer, { type Browser } from 'puppeteer-core'
import { CLAUDE_CONVERSATION_EXTRACTOR } from './ClaudeConversationExtractor.js'

/**
 * Runs the real claude.ai page script against small HTML fragments that copy the
 * structure observed on 2026-11-02 (nested reply and user scopes, message actions
 * inside the reply) and the older markers the script still supports.
 *
 * Not covered here: the 3000 character and 30 message caps that the script still
 * applies, and the buttons that can sit inside a reply body.
 */

const NL = String.fromCharCode(10)
const LIMIT = 15000
let browser: Browser

type Captured = { role: string, text: string }

beforeAll(async () => {
  const executablePath = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].find(path => path && existsSync(path))
  if (!executablePath) throw new Error('Chrome unavailable for the Claude extractor tests.')
  browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
  })
}, 30000)

afterAll(async () => {
  await browser?.close()
})

async function capture(html: string): Promise<Captured[]> {
  const page = await browser.newPage()
  try {
    await page.setContent('<!DOCTYPE html><html><body>' + html + '</body></html>')
    const raw = await page.evaluate(CLAUDE_CONVERSATION_EXTRACTOR) as string
    return JSON.parse(raw) as Captured[]
  } finally {
    await page.close()
  }
}

const userRow = (text: string) => `
  <div data-transcript-row>
    <div data-user-scope class='message-row'>
      <div class='message-row'>
        <div data-testid='user-message'>${text}</div>
      </div>
    </div>
  </div>`

const replyRow = (blocks: string[]) => `
  <div data-transcript-row>
    <div data-reply-scope class='message-row'>
      <div class='message-row'>
        <div data-testid='assistant-message' data-is-streaming='false'>
          ${blocks.map(block => `<div class='standard-markdown'><p>${block}</p></div>`).join('')}
          <div data-testid='message-actions'><button>Copiar</button><button>Reintentar</button></div>
        </div>
      </div>
    </div>
  </div>`

describe('Claude conversation extractor', () => {
  test('reads each message once from the nested reply and user scopes, in page order', async () => {
    const messages = await capture(
      userRow('Primera pregunta') + replyRow(['Primera respuesta']) +
      userRow('Segunda pregunta') + replyRow(['Segunda respuesta']),
    )
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(messages.map(message => message.text)).toEqual([
      'Primera pregunta', 'Primera respuesta', 'Segunda pregunta', 'Segunda respuesta',
    ])
  }, LIMIT)

  test('keeps a reply that opens the visible part of the conversation', async () => {
    const messages = await capture(
      replyRow(['Respuesta anterior']) + userRow('Pregunta') + replyRow(['Respuesta nueva']),
    )
    expect(messages.map(message => message.role)).toEqual(['assistant', 'user', 'assistant'])
  }, LIMIT)

  test('joins the text blocks of one reply and leaves out its message actions', async () => {
    const messages = await capture(replyRow(['Primer bloque', 'Segundo bloque']))
    expect(messages).toHaveLength(1)
    expect(messages[0]?.text).toBe('Primer bloque' + NL + NL + 'Segundo bloque')
    expect(messages[0]?.text).not.toContain('Copiar')
  }, LIMIT)

  test('does not count a body block nested inside another body block twice', async () => {
    const messages = await capture(
      `<div data-testid='assistant-message'><div class='standard-markdown'><div class='progressive-markdown'><p>Texto anidado</p></div></div></div>`,
    )
    expect(messages).toEqual([{ role: 'assistant', text: 'Texto anidado' }])
  }, LIMIT)

  test('keeps only the outermost element when markers are nested', async () => {
    const messages = await capture(
      `<div data-testid='assistant-message'><div class='font-claude-message'><div class='standard-markdown'><p>Una sola vez</p></div></div></div>`,
    )
    expect(messages).toEqual([{ role: 'assistant', text: 'Una sola vez' }])
  }, LIMIT)

  test('still reads the older user and reply markers', async () => {
    const messages = await capture(
      `<div class='font-user-message'>Pregunta vieja</div><div class='font-claude-message'>Respuesta vieja</div>`,
    )
    expect(messages).toEqual([
      { role: 'user', text: 'Pregunta vieja' },
      { role: 'assistant', text: 'Respuesta vieja' },
    ])
  }, LIMIT)

  test('skips elements without a recognised marker and messages without text', async () => {
    const messages = await capture(
      `<div class='message-row'>Texto suelto sin marca</div><div data-testid='user-message'>   </div><div data-testid='user-message'>Pregunta real</div>`,
    )
    expect(messages).toEqual([{ role: 'user', text: 'Pregunta real' }])
  }, LIMIT)

  test('returns an empty list when the page shows no conversation', async () => {
    expect(await capture('<p>Nada que capturar</p>')).toEqual([])
  }, LIMIT)

  test('is the script the capture uses for claude', () => {
    const source = readFileSync(join(import.meta.dir, 'WebSessionConversationSnapshot.ts'), 'utf8')
    expect(source.includes('claude: CLAUDE_CONVERSATION_EXTRACTOR,')).toBe(true)
  })
})
