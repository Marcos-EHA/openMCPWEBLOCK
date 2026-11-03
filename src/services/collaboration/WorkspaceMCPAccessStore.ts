import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const WORKSPACE_MCP_CAPABILITIES = [
  'workspace.safe_read',
  'workspace.read',
  'workspace.collaborate',
  'instances.inspect',
  'instances.interact',
  'conversations.read',
  'conversations.interact',
  'canvas.write',
  'canvas.approve',
] as const

export type WorkspaceMCPCapability = typeof WORKSPACE_MCP_CAPABILITIES[number]

export interface WorkspaceMCPAccess {
  participantId: string
  provider: string
  displayName: string
  capabilities: WorkspaceMCPCapability[]
  createdAt: number
  expiresAt?: number
  lastSeenAt?: number
  revokedAt?: number
  linkedConversation?: {
    instanceId: string
    conversationId: string
    platformId: string
    title?: string
    model?: string
  }
}

interface StoredAccess extends WorkspaceMCPAccess { tokenHash: string }
interface StoredInvite { codeHash: string; capabilities: WorkspaceMCPCapability[]; expiresAt: number }
interface AccessState { accesses: StoredAccess[]; invites: StoredInvite[] }

export class WorkspaceMCPAccessError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const CODE_TTL_MS = 10 * 60_000
const MAX_ACTIVE_ACCESS = 50
const MAX_FAILED_REDEEMS = 10
const FAILED_WINDOW_MS = 60_000
const HEX_64 = /^[0-9a-f]{64}$/
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/
const SAFE_LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,59}$/u
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  return left.length === right.length && timingSafeEqual(left, right)
}

function isCapability(value: unknown): value is WorkspaceMCPCapability {
  return typeof value === 'string' &&
    (WORKSPACE_MCP_CAPABILITIES as readonly string[]).includes(value)
}

function publicAccess({ tokenHash: _tokenHash, ...access }: StoredAccess): WorkspaceMCPAccess {
  return {
    ...access,
    capabilities: [...access.capabilities],
    ...(access.linkedConversation ? {
      linkedConversation: { ...access.linkedConversation },
    } : {}),
  }
}

export class WorkspaceMCPAccessStore {
  private state: AccessState = { accesses: [], invites: [] }
  private failedRedeems: number[] = []
  private readonly unsavedRevocations = new Set<string>()
  private loadedText: string | undefined

  constructor(
    private readonly directory = join(process.cwd(), '.openmcp', 'workspace-mcp-access'),
    private readonly now: () => number = Date.now,
  ) {
    mkdirSync(directory, { recursive: true })
    this.protectDirectory()
    if (!existsSync(this.file())) return
    const text = readFileSync(this.file(), 'utf8')
    this.state = this.parseState(text)
    this.loadedText = text
  }

  private file(): string {
    return join(this.directory, 'access.json')
  }

  private protectDirectory(): void {
    const file = join(this.directory, '.gitignore')
    try {
      writeFileSync(file, '*\n', { encoding: 'utf8', flag: 'wx' })
      return
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error
    }
    if (!readFileSync(file, 'utf8').split('\n').some(line => line.trim() === '*')) {
      throw new Error(`Workspace MCP access folder is not protected from git: ${file}`)
    }
  }

  private parseState(text: string): AccessState {
    let value: AccessState
    try {
      value = JSON.parse(text) as AccessState
    } catch {
      throw new Error(`Invalid saved Workspace MCP access file: ${this.file()}`)
    }
    const validAccess = (entry: StoredAccess) =>
      typeof entry.participantId === 'string' &&
      typeof entry.provider === 'string' &&
      typeof entry.displayName === 'string' &&
      HEX_64.test(entry.tokenHash) &&
      Number.isFinite(entry.createdAt) &&
      (entry.expiresAt === undefined || Number.isFinite(entry.expiresAt)) &&
      Array.isArray(entry.capabilities) &&
      entry.capabilities.every(isCapability) &&
      (entry.linkedConversation === undefined ||
        (typeof entry.linkedConversation.instanceId === 'string' &&
          typeof entry.linkedConversation.conversationId === 'string' &&
          typeof entry.linkedConversation.platformId === 'string' &&
          (entry.linkedConversation.title === undefined || typeof entry.linkedConversation.title === 'string') &&
          (entry.linkedConversation.model === undefined || typeof entry.linkedConversation.model === 'string')))
    const validInvite = (invite: StoredInvite) =>
      HEX_64.test(invite.codeHash) &&
      Number.isFinite(invite.expiresAt) &&
      Array.isArray(invite.capabilities) &&
      invite.capabilities.every(isCapability)
    if (!value || !Array.isArray(value.accesses) || !Array.isArray(value.invites) ||
      value.accesses.some(entry => !validAccess(entry)) ||
      value.invites.some(invite => !validInvite(invite))) {
      throw new Error(`Invalid saved Workspace MCP access file: ${this.file()}`)
    }
    return value
  }

  private refresh(): void {
    let text: string
    try {
      text = readFileSync(this.file(), 'utf8')
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return
      throw error
    }
    if (text === this.loadedText) return
    const loaded = this.parseState(text)
    this.state = {
      invites: loaded.invites,
      accesses: loaded.accesses.map(access => {
        const previous = this.state.accesses.find(item => item.participantId === access.participantId)
        return {
          ...access,
          ...(previous?.lastSeenAt ? { lastSeenAt: previous.lastSeenAt } : {}),
          ...(previous?.revokedAt ? { revokedAt: previous.revokedAt } : {}),
        }
      }),
    }
    this.loadedText = text
  }

  private commit(state: AccessState): void {
    this.protectDirectory()
    const text = JSON.stringify(state)
    const destination = this.file()
    const temporary = `${destination}.${randomBytes(8).toString('hex')}.tmp`
    try {
      writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      renameSync(temporary, destination)
    } finally {
      try { unlinkSync(temporary) } catch { /* renamed, or never created */ }
    }
    this.state = state
    this.loadedText = text
    this.unsavedRevocations.clear()
  }

  createInvite(capabilities: readonly WorkspaceMCPCapability[]): { code: string; expiresAt: number } {
    this.refresh()
    if (!Array.isArray(capabilities) || capabilities.length === 0 ||
      capabilities.some(capability => !isCapability(capability))) {
      throw new WorkspaceMCPAccessError(400, 'Choose at least one supported Workspace permission.')
    }
    const raw = randomBytes(6).toString('hex').toUpperCase()
    const expiresAt = this.now() + CODE_TTL_MS
    this.commit({
      ...this.state,
      invites: [{
        codeHash: sha256(raw),
        capabilities: [...new Set(capabilities)],
        expiresAt,
      }],
    })
    return { code: raw.match(/.{4}/g)!.join('-'), expiresAt }
  }

  createAccess(
    identity: { participantId: unknown; provider: unknown; displayName: unknown },
    capabilities: readonly WorkspaceMCPCapability[],
    options: { expiresAt?: number } = {},
  ): { access: WorkspaceMCPAccess; token: string } {
    this.refresh()
    const participantId = typeof identity.participantId === 'string' ? identity.participantId.trim() : ''
    const provider = typeof identity.provider === 'string' ? identity.provider.trim() : ''
    const displayName = typeof identity.displayName === 'string' ? identity.displayName.trim() : ''
    if (!SAFE_ID.test(participantId) || !SAFE_LABEL.test(provider) || !SAFE_LABEL.test(displayName)) {
      throw new WorkspaceMCPAccessError(400, 'Participant ID, provider, or display name is invalid.')
    }
    if (!Array.isArray(capabilities) || capabilities.length === 0 ||
      capabilities.some(capability => !isCapability(capability))) {
      throw new WorkspaceMCPAccessError(400, 'Choose at least one supported Workspace permission.')
    }
    if (options.expiresAt !== undefined &&
      (!Number.isFinite(options.expiresAt) || options.expiresAt <= this.now())) {
      throw new WorkspaceMCPAccessError(400, 'Workspace access expiry must be in the future.')
    }
    this.assertNoActiveAccess(participantId)
    const isActive = (access: StoredAccess) =>
      !access.revokedAt && (access.expiresAt === undefined || access.expiresAt > this.now())
    if (this.state.accesses.filter(isActive).length >= MAX_ACTIVE_ACCESS) {
      throw new WorkspaceMCPAccessError(409, 'Maximum number of active Workspace MCP participants reached.')
    }
    const token = randomBytes(32).toString('base64url')
    const access: StoredAccess = {
      participantId,
      provider,
      displayName,
      capabilities: [...new Set(capabilities)],
      createdAt: this.now(),
      ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
      tokenHash: sha256(token),
    }
    this.commit({ ...this.state, accesses: [...this.state.accesses, access] })
    return { access: publicAccess(access), token }
  }

  assertNoActiveAccess(participantId: string): void {
    this.refresh()
    const hasActiveAccess = this.state.accesses.some(access =>
      access.participantId === participantId &&
      !access.revokedAt &&
      (access.expiresAt === undefined || access.expiresAt > this.now()),
    )
    if (hasActiveAccess) {
      throw new WorkspaceMCPAccessError(
        409,
        'This participant ID already has active Workspace access; no new request was created. ' +
          'The token is held by the client that completed pairing. Reconnect that client, or revoke its grant ' +
          'before requesting access for this ID again.',
      )
    }
  }

  redeem(
    code: unknown,
    identity: { participantId: unknown; provider: unknown; displayName: unknown },
  ): { access: WorkspaceMCPAccess; token: string } {
    this.refresh()
    const now = this.now()
    this.failedRedeems = this.failedRedeems.filter(time => now - time < FAILED_WINDOW_MS)
    if (this.failedRedeems.length >= MAX_FAILED_REDEEMS) {
      throw new WorkspaceMCPAccessError(429, 'Too many invalid invitation attempts; try again later.')
    }
    const participantId = typeof identity.participantId === 'string' ? identity.participantId.trim() : ''
    const provider = typeof identity.provider === 'string' ? identity.provider.trim() : ''
    const displayName = typeof identity.displayName === 'string' ? identity.displayName.trim() : ''
    if (!SAFE_ID.test(participantId) || !SAFE_LABEL.test(provider) || !SAFE_LABEL.test(displayName)) {
      throw new WorkspaceMCPAccessError(400, 'Participant ID, provider, or display name is invalid.')
    }
    const normalizedCode = typeof code === 'string' ? code.replace(/-/g, '').trim().toUpperCase() : ''
    const hash = normalizedCode.length <= 40 ? sha256(normalizedCode) : ''
    const invites = this.state.invites.filter(invite => invite.expiresAt > now)
    const invite = hash ? invites.find(item => safeEqualHex(item.codeHash, hash)) : undefined
    if (!invite) {
      this.failedRedeems.push(now)
      throw new WorkspaceMCPAccessError(401, 'Invalid or expired Workspace MCP invitation.')
    }
    if (this.state.accesses.some(access => access.participantId === participantId && !access.revokedAt)) {
      throw new WorkspaceMCPAccessError(409, 'This participant ID already has active Workspace access.')
    }
    if (this.state.accesses.filter(access => !access.revokedAt).length >= MAX_ACTIVE_ACCESS) {
      throw new WorkspaceMCPAccessError(409, 'Maximum number of active Workspace MCP participants reached.')
    }
    const token = randomBytes(32).toString('base64url')
    const access: StoredAccess = {
      participantId,
      provider,
      displayName,
      capabilities: [...invite.capabilities],
      createdAt: now,
      tokenHash: sha256(token),
    }
    this.commit({
      accesses: [...this.state.accesses, access],
      invites: invites.filter(item => item !== invite),
    })
    return { access: publicAccess(access), token }
  }

  authenticate(token: unknown): WorkspaceMCPAccess | undefined {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return undefined
    this.refresh()
    const hash = sha256(token)
    const access = this.state.accesses.find(item =>
      !item.revokedAt &&
      (item.expiresAt === undefined || item.expiresAt > this.now()) &&
      safeEqualHex(item.tokenHash, hash))
    if (!access) return undefined
    access.lastSeenAt = this.now()
    return publicAccess(access)
  }

  revoke(participantId: string): boolean {
    this.refresh()
    if (this.unsavedRevocations.has(participantId)) {
      try {
        this.commit(this.state)
        return true
      } catch (error) {
        throw new WorkspaceMCPAccessError(
          500,
          'Access is blocked in memory, but saving its revocation failed; it may become valid again after restart. ' +
            (error instanceof Error ? error.message : String(error)),
        )
      }
    }
    const access = this.state.accesses.find(item =>
      item.participantId === participantId && !item.revokedAt)
    if (!access) return false
    const revokedAt = this.now()
    const next: AccessState = {
      ...this.state,
      accesses: this.state.accesses.map(item =>
        item === access ? { ...item, revokedAt } : item),
    }
    this.state = next
    this.unsavedRevocations.add(participantId)
    try {
      this.commit(next)
    } catch (error) {
      throw new WorkspaceMCPAccessError(
        500,
        'Access is blocked in memory, but saving its revocation failed; it may become valid again after restart. ' +
          (error instanceof Error ? error.message : String(error)),
      )
    }
    return true
  }

  updateCapabilities(
    participantId: string,
    capabilities: readonly WorkspaceMCPCapability[],
  ): WorkspaceMCPAccess | undefined {
    this.refresh()
    if (!Array.isArray(capabilities) || capabilities.length === 0 ||
      capabilities.some(capability => !isCapability(capability))) {
      throw new WorkspaceMCPAccessError(400, 'Choose at least one supported Workspace permission.')
    }
    const access = this.state.accesses.find(item =>
      item.participantId === participantId &&
      !item.revokedAt &&
      (item.expiresAt === undefined || item.expiresAt > this.now()),
    )
    if (!access) return undefined
    const nextCapabilities = [...new Set(capabilities)]
    this.commit({
      ...this.state,
      accesses: this.state.accesses.map(item => item === access
        ? {
          ...item,
          capabilities: nextCapabilities,
          ...(!nextCapabilities.includes('conversations.read') &&
            !nextCapabilities.includes('conversations.interact')
            ? { linkedConversation: undefined }
            : {}),
        }
        : item),
    })
    return publicAccess(this.state.accesses.find(item => item.participantId === participantId)!)
  }

  linkConversation(
    participantId: string,
    link: WorkspaceMCPAccess['linkedConversation'],
  ): WorkspaceMCPAccess | undefined {
    this.refresh()
    const access = this.state.accesses.find(item =>
      item.participantId === participantId && !item.revokedAt)
    if (!access) return undefined
    if (link &&
      (!access.capabilities.includes('conversations.read') &&
        !access.capabilities.includes('conversations.interact'))) {
      throw new WorkspaceMCPAccessError(403, 'This participant was not granted conversation access.')
    }
    this.commit({
      ...this.state,
      accesses: this.state.accesses.map(item =>
        item === access ? { ...item, linkedConversation: link } : item),
    })
    return publicAccess(this.state.accesses.find(item => item.participantId === participantId)!)
  }

  list(): WorkspaceMCPAccess[] {
    this.refresh()
    return this.state.accesses.map(publicAccess)
  }

  hasPendingInvites(): boolean {
    this.refresh()
    return this.state.invites.some(invite => invite.expiresAt > this.now())
  }

  latestPendingInviteExpiry(): number | undefined {
    this.refresh()
    return this.state.invites
      .filter(invite => invite.expiresAt > this.now())
      .reduce<number | undefined>(
        (latest, invite) => latest === undefined ? invite.expiresAt : Math.max(latest, invite.expiresAt),
        undefined,
      )
  }
}

let defaultStore: WorkspaceMCPAccessStore | undefined

export function getWorkspaceMCPAccessStore(): WorkspaceMCPAccessStore {
  defaultStore ??= new WorkspaceMCPAccessStore()
  return defaultStore
}
