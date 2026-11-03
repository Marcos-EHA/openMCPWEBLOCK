import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export type WorkspaceInstanceChatRole = 'user' | 'assistant' | 'status' | 'error'

/**
 * Evidence that a prompt reached the instance.
 * 'submitted' only when the adapter verified the send, 'not-sent' when a
 * pre-send check aborted it, 'unknown' when it cannot be confirmed.
 */
export type WorkspaceChatDelivery = 'submitted' | 'unknown' | 'not-sent'

/**
 * Evidence about the assistant reply.
 * 'complete' and 'truncated' are only valid on assistant records that carry
 * text actually captured from the instance.
 */
export type WorkspaceChatResponseState = 'complete' | 'truncated' | 'pending' | 'indeterminate' | 'failed'

export interface WorkspaceInstanceChatMessage {
  id: string
  instanceId: string
  conversationId: string
  role: WorkspaceInstanceChatRole
  text: string
  timestamp: number
  model?: string
  /** Platform the instance runs on, only when it was verified. */
  platformId?: string
  /** Groups the user prompt and the records that describe its outcome. */
  exchangeId?: string
  delivery?: WorkspaceChatDelivery
  responseState?: WorkspaceChatResponseState
  modelVerified?: boolean
  /** Short technical detail, never page or user content. */
  diagnostic?: string
  /** Marks an earlier uncertain exchange as reviewed by the user. */
  resolvesExchangeId?: string
}

export type WorkspaceExchangeState = WorkspaceChatResponseState | 'awaiting-response'

export interface WorkspaceExchangeStatus {
  exchangeId: string
  state: WorkspaceExchangeState
  delivery?: WorkspaceChatDelivery
  /** True while resending the prompt could duplicate it. */
  unresolved: boolean
}

export interface WorkspaceConversationSummary {
  instanceId: string
  conversationId: string
  messageCount: number
  firstTimestamp: number
  lastTimestamp: number
  platformId?: string
  model?: string
  modelVerified?: boolean
  lastExchange?: WorkspaceExchangeStatus
}

export interface ListConversationsOptions {
  instanceId?: string
  excludeInstanceIds?: readonly string[]
  limit?: number
}

type AppendInput = Omit<WorkspaceInstanceChatMessage, 'id' | 'timestamp'> & { timestamp?: number }

const MAX_MESSAGES = 1_000
const MAX_PER_CONVERSATION = 200
const MAX_TEXT_LENGTH = 50_000
const MAX_DIAGNOSTIC_LENGTH = 500
const MAX_SHORT_ID_LENGTH = 100
const ROLES: readonly string[] = ['user', 'assistant', 'status', 'error']
const DELIVERY_VALUES: readonly string[] = ['submitted', 'unknown', 'not-sent']
const RESPONSE_STATE_VALUES: readonly string[] = ['complete', 'truncated', 'pending', 'indeterminate', 'failed']

function defaultStorePath(): string {
  const appData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  const projectKey = createHash('sha256').update(process.cwd()).digest('hex').slice(0, 20)
  return join(appData, 'openMCPWEBLOCK', 'workspace-instance-chats', `${projectKey}.jsonl`)
}

function conversationKey(message: { instanceId: string; conversationId: string }): string {
  return `${message.instanceId}\0${message.conversationId}`
}

function isOptionalString(value: unknown, maxLength: number): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= maxLength)
}

function isChatMessage(value: unknown): value is WorkspaceInstanceChatMessage {
  if (!value || typeof value !== 'object') return false
  const message = value as Partial<WorkspaceInstanceChatMessage>
  return typeof message.id === 'string' &&
    typeof message.instanceId === 'string' &&
    typeof message.conversationId === 'string' &&
    ROLES.includes(message.role ?? '') &&
    typeof message.text === 'string' &&
    Number.isSafeInteger(message.timestamp) &&
    (message.model === undefined || typeof message.model === 'string') &&
    isOptionalString(message.platformId, MAX_SHORT_ID_LENGTH) &&
    isOptionalString(message.exchangeId, MAX_SHORT_ID_LENGTH) &&
    isOptionalString(message.resolvesExchangeId, MAX_SHORT_ID_LENGTH) &&
    isOptionalString(message.diagnostic, MAX_DIAGNOSTIC_LENGTH) &&
    (message.delivery === undefined || DELIVERY_VALUES.includes(message.delivery)) &&
    (message.responseState === undefined || RESPONSE_STATE_VALUES.includes(message.responseState)) &&
    (message.modelVerified === undefined || typeof message.modelVerified === 'boolean')
}

/** Derives the outcome of the most recent exchange from its records. */
function latestExchange(messages: readonly WorkspaceInstanceChatMessage[]): WorkspaceExchangeStatus | undefined {
  let exchangeId: string | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const candidate = messages[index]!.exchangeId
    if (candidate) {
      exchangeId = candidate
      break
    }
  }
  if (!exchangeId) return undefined
  let state: WorkspaceExchangeState = 'awaiting-response'
  let delivery: WorkspaceChatDelivery | undefined
  let reviewed = false
  for (const message of messages) {
    if (message.resolvesExchangeId === exchangeId) reviewed = true
    if (message.exchangeId !== exchangeId) continue
    if (message.responseState) state = message.responseState
    if (message.delivery) delivery = message.delivery
  }
  const safeToResend = state === 'complete' || state === 'truncated' ||
    (state === 'failed' && delivery === 'not-sent')
  return {
    exchangeId,
    state,
    ...(delivery ? { delivery } : {}),
    unresolved: !safeToResend && !reviewed,
  }
}

export class WorkspaceInstanceChatStore {
  private messages: WorkspaceInstanceChatMessage[] = []
  private initialized = false
  private needsCompaction = false
  private skippedRecords = 0
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly filePath = defaultStorePath()) {}

  /** Number of unreadable records moved to the quarantine file on load. */
  get skippedRecordCount(): number {
    return this.skippedRecords
  }

  async list(instanceId: string, conversationId = 'main', limit = MAX_PER_CONVERSATION): Promise<WorkspaceInstanceChatMessage[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PER_CONVERSATION) {
      throw new RangeError(`limit must be between 1 and ${MAX_PER_CONVERSATION}.`)
    }
    await this.runExclusive(async () => this.initialize())
    return this.messages
      .filter(message => message.instanceId === instanceId && message.conversationId === conversationId)
      .slice(-limit)
      .map(message => ({ ...message }))
  }

  /** Metadata only: never returns message text. */
  async listConversations(options: ListConversationsOptions = {}): Promise<WorkspaceConversationSummary[]> {
    const limit = options.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new RangeError('limit must be between 1 and 200.')
    }
    await this.runExclusive(async () => this.initialize())
    const excluded = new Set(options.excludeInstanceIds ?? [])
    const groups = new Map<string, WorkspaceInstanceChatMessage[]>()
    for (const message of this.messages) {
      if (excluded.has(message.instanceId)) continue
      if (options.instanceId !== undefined && message.instanceId !== options.instanceId) continue
      const key = conversationKey(message)
      const group = groups.get(key)
      if (group) group.push(message)
      else groups.set(key, [message])
    }
    const summaries: WorkspaceConversationSummary[] = []
    for (const group of groups.values()) {
      const first = group[0]!
      const last = group[group.length - 1]!
      let platformId: string | undefined
      let model: string | undefined
      let modelVerified: boolean | undefined
      for (let index = group.length - 1; index >= 0; index--) {
        const entry = group[index]!
        platformId ??= entry.platformId
        if (model === undefined && entry.model) {
          model = entry.model
          modelVerified = entry.modelVerified
        }
      }
      const lastExchange = latestExchange(group)
      summaries.push({
        instanceId: first.instanceId,
        conversationId: first.conversationId,
        messageCount: group.length,
        firstTimestamp: first.timestamp,
        lastTimestamp: last.timestamp,
        ...(platformId ? { platformId } : {}),
        ...(model ? { model } : {}),
        ...(modelVerified !== undefined ? { modelVerified } : {}),
        ...(lastExchange ? { lastExchange } : {}),
      })
    }
    return summaries.sort((a, b) => b.lastTimestamp - a.lastTimestamp).slice(0, limit)
  }

  /** Returns the latest exchange only if resending could duplicate its prompt. */
  async getUnresolvedExchange(instanceId: string, conversationId: string): Promise<WorkspaceExchangeStatus | undefined> {
    await this.runExclusive(async () => this.initialize())
    const exchange = latestExchange(this.messages.filter(message =>
      message.instanceId === instanceId && message.conversationId === conversationId))
    return exchange?.unresolved ? exchange : undefined
  }

  async append(input: AppendInput): Promise<WorkspaceInstanceChatMessage> {
    if (!input.instanceId.trim() || input.instanceId.length > 150) {
      throw new TypeError('instanceId must contain between 1 and 150 characters.')
    }
    if (!input.conversationId.trim() || input.conversationId.length > 200) {
      throw new TypeError('conversationId must contain between 1 and 200 characters.')
    }
    if (input.text.length > MAX_TEXT_LENGTH) {
      throw new RangeError(`Chat messages cannot exceed ${MAX_TEXT_LENGTH} characters.`)
    }
    for (const [name, value] of [
      ['platformId', input.platformId],
      ['exchangeId', input.exchangeId],
      ['resolvesExchangeId', input.resolvesExchangeId],
    ] as const) {
      if (value !== undefined && (!value.trim() || value.length > MAX_SHORT_ID_LENGTH)) {
        throw new TypeError(`${name} must contain between 1 and ${MAX_SHORT_ID_LENGTH} characters.`)
      }
    }
    if ((input.responseState === 'complete' || input.responseState === 'truncated') &&
      input.role !== 'assistant') {
      throw new TypeError('Only an assistant record can be marked as a captured response.')
    }
    const message: WorkspaceInstanceChatMessage = {
      ...input,
      ...(input.diagnostic !== undefined
        ? { diagnostic: input.diagnostic.slice(0, MAX_DIAGNOSTIC_LENGTH) }
        : {}),
      id: randomUUID(),
      timestamp: input.timestamp ?? Date.now(),
    }
    await this.runExclusive(async () => {
      await this.initialize()
      this.messages.push(message)
      const key = conversationKey(message)
      const overConversationCap = this.messages
        .filter(entry => conversationKey(entry) === key).length > MAX_PER_CONVERSATION
      if (this.needsCompaction || overConversationCap || this.messages.length > MAX_MESSAGES) {
        this.trimHistory(key)
        await this.persist()
        this.needsCompaction = false
      } else {
        await appendFile(this.filePath, `${JSON.stringify(message)}\n`, { encoding: 'utf8', mode: 0o600 })
      }
    })
    return { ...message }
  }

  async moveConversation(instanceId: string, fromConversationId: string, toConversationId: string): Promise<void> {
    if (fromConversationId === toConversationId) return
    await this.runExclusive(async () => {
      await this.initialize()
      this.messages = this.messages.map(message =>
        message.instanceId === instanceId && message.conversationId === fromConversationId
          ? { ...message, conversationId: toConversationId }
          : message,
      )
      this.trimHistory(conversationKey({ instanceId, conversationId: toConversationId }))
      await this.persist()
      this.needsCompaction = false
    })
  }

  /**
   * Moves only the records of one exchange from a provisional conversation id
   * ('main' or 'new') to the identified one. Unrelated history stored under the
   * source id, and every other instance, stays where it is. Returns how many
   * records moved.
   */
  async moveExchange(
    instanceId: string,
    fromConversationId: string,
    toConversationId: string,
    exchangeId: string,
  ): Promise<number> {
    if (!toConversationId.trim() || toConversationId.length > 200) {
      throw new TypeError('conversationId must contain between 1 and 200 characters.')
    }
    if (!exchangeId.trim() || exchangeId.length > MAX_SHORT_ID_LENGTH) {
      throw new TypeError(`exchangeId must contain between 1 and ${MAX_SHORT_ID_LENGTH} characters.`)
    }
    if (fromConversationId === toConversationId) return 0
    let moved = 0
    await this.runExclusive(async () => {
      await this.initialize()
      this.messages = this.messages.map(message => {
        if (message.instanceId !== instanceId || message.conversationId !== fromConversationId) return message
        if (message.exchangeId !== exchangeId && message.resolvesExchangeId !== exchangeId) return message
        moved++
        return { ...message, conversationId: toConversationId }
      })
      if (moved === 0) return
      this.trimHistory(conversationKey({ instanceId, conversationId: toConversationId }))
      await this.persist()
      this.needsCompaction = false
    })
    return moved
  }

  private async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.queue
    let release!: () => void
    this.queue = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return
    await mkdir(dirname(this.filePath), { recursive: true })
    const loaded: WorkspaceInstanceChatMessage[] = []
    const quarantined: string[] = []
    let compact = false
    try {
      const contents = await readFile(this.filePath, 'utf8')
      // A final record without a newline would get glued to the next append.
      if (contents.length > 0 && !contents.endsWith('\n')) compact = true
      for (const line of contents.split(/\r?\n/).filter(Boolean)) {
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          quarantined.push(line)
          continue
        }
        if (isChatMessage(parsed)) loaded.push(parsed)
        else quarantined.push(line)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (quarantined.length > 0) {
      // Keep unreadable records out of the active history without losing them.
      await appendFile(`${this.filePath}.corrupt`, `${quarantined.join('\n')}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      compact = true
    }
    this.messages = loaded
    this.skippedRecords = quarantined.length
    this.trimHistory()
    this.needsCompaction = compact || this.needsCompaction
    this.initialized = true
  }

  /**
   * Caps every conversation at MAX_PER_CONVERSATION, then, if the global cap
   * is still exceeded, drops whole least-recently-active conversations so one
   * busy instance cannot silently evict the history of another.
   */
  private trimHistory(protectedKey?: string): void {
    const perConversation = new Map<string, number>()
    const kept: WorkspaceInstanceChatMessage[] = []
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index]!
      const key = conversationKey(message)
      const count = perConversation.get(key) ?? 0
      if (count < MAX_PER_CONVERSATION) {
        perConversation.set(key, count + 1)
        kept.push(message)
      }
    }
    kept.reverse()
    this.messages = kept
    if (this.messages.length <= MAX_MESSAGES) return

    const lastIndex = new Map<string, number>()
    this.messages.forEach((message, index) => lastIndex.set(conversationKey(message), index))
    const oldestFirst = [...lastIndex.entries()].sort((a, b) => a[1] - b[1])
    // A conversation whose last exchange could still be duplicated by a resend
    // keeps its records: evicting it would silently lift the resend block.
    const groups = new Map<string, WorkspaceInstanceChatMessage[]>()
    for (const message of this.messages) {
      const key = conversationKey(message)
      const group = groups.get(key)
      if (group) group.push(message)
      else groups.set(key, [message])
    }
    const unresolvedKeys = new Set<string>()
    for (const [key, group] of groups) {
      if (latestExchange(group)?.unresolved) unresolvedKeys.add(key)
    }
    const evicted = new Set<string>()
    let total = this.messages.length
    for (const [key] of oldestFirst) {
      if (total <= MAX_MESSAGES) break
      if (key === protectedKey || unresolvedKeys.has(key)) continue
      evicted.add(key)
      total -= perConversation.get(key) ?? 0
    }
    this.messages = this.messages.filter(message => !evicted.has(conversationKey(message)))
  }

  private async persist(): Promise<void> {
    const serialized = this.messages.map(message => JSON.stringify(message)).join('\n') + (this.messages.length ? '\n' : '')
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`
    await writeFile(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, this.filePath)
  }
}

export const workspaceInstanceChatStore = new WorkspaceInstanceChatStore()
