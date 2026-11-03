import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export class LaptopPairingError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export interface LaptopMachine {
  id: string
  displayName: string
  createdAt: number
  lastSeenAt?: number
  revokedAt?: number
}
interface StoredMachine extends LaptopMachine { tokenHash: string }
interface StoredCode { codeHash: string; expiresAt: number }
interface PairingState { machines: StoredMachine[]; codes: StoredCode[] }

const CODE_TTL_MS = 10 * 60_000
const MAX_PENDING_CODES = 5
const MAX_ACTIVE_MACHINES = 20
const MAX_FAILED_REDEEMS = 10
const FAILED_WINDOW_MS = 60_000
const HEX_64 = /^[0-9a-f]{64}$/
// Shown in the host UI and chosen by a remote machine, so keep it to a conservative character set.
const DISPLAY_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,59}$/u

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  return left.length === right.length && timingSafeEqual(left, right)
}

function publicMachine(machine: StoredMachine): LaptopMachine {
  const { tokenHash: _tokenHash, ...rest } = machine
  return { ...rest }
}

function normalizeCode(code: string): string {
  return code.replace(/-/g, '').trim().toUpperCase()
}

/**
 * Explicit, revocable pairing between this host and a remote laptop.
 * Plaintext pairing codes and tokens are returned once and never stored;
 * only SHA-256 hashes are persisted.
 */
export class LaptopPairingStore {
  private state: PairingState = { machines: [], codes: [] }
  private failedRedeems: number[] = []
  private readonly unsavedRevocations = new Set<string>()
  // Exact text of the pairing file as last read or written by this process (undefined: none yet).
  private loadedText: string | undefined

  constructor(
    private readonly directory?: string,
    private readonly now: () => number = Date.now,
  ) {
    if (!directory) return
    mkdirSync(directory, { recursive: true })
    this.protectDirectory(directory)
    const file = this.file()
    if (!existsSync(file)) return
    const text = readFileSync(file, 'utf8')
    this.state = this.parseState(text)
    this.loadedText = text
  }

  // Keeps pairing data out of version control without touching the project's own .gitignore:
  // a rule that matches everything, written inside this folder, makes git ignore all of its
  // contents, itself included. It never overwrites an existing file and fails closed: if the file cannot be
  // written, or an existing one lacks the catch-all rule, the store refuses to start. It also
  // runs before every save, so a folder recreated without it is protected again.
  private protectDirectory(directory: string): void {
    const file = join(directory, '.gitignore')
    try {
      writeFileSync(file, '*\n', { encoding: 'utf8', flag: 'wx' })
      return
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error
    }
    // An existing file is never overwritten, but it must already ignore everything in the folder.
    const rules = readFileSync(file, 'utf8').split('\n').map(line => line.trim())
    if (!rules.includes('*')) {
      throw new Error(
        'The pairing folder already has a .gitignore without a "*" rule, so git could version the pairing data. ' +
          'Add a line containing only * to ' + file + ' (or remove that file) before pairing laptops.',
      )
    }
  }

  // Another process (for example a second terminal revoking a laptop) may change the pairing file.
  // Re-reading it when it changes makes a revocation effective everywhere at once. An invalid
  // file throws, so nothing is accepted from an unreadable state; a missing or momentarily
  // unreadable file keeps the in-memory state and is retried on the next call.
  private readText(): string | undefined {
    if (!this.directory) return undefined
    try {
      return readFileSync(this.file(), 'utf8')
    } catch {
      return undefined
    }
  }

  private parseState(text: string): PairingState {
    let value: PairingState
    try {
      value = JSON.parse(text) as PairingState
    } catch {
      throw new Error('Invalid saved laptop pairing file: ' + this.file())
    }
    if (!value || !Array.isArray(value.machines) || !Array.isArray(value.codes) ||
      value.machines.some(m => typeof m.id !== 'string' || !HEX_64.test(m.tokenHash) ||
        typeof m.displayName !== 'string' || !Number.isFinite(m.createdAt)) ||
      value.codes.some(c => !HEX_64.test(c.codeHash) || !Number.isFinite(c.expiresAt))) {
      throw new Error('Invalid saved laptop pairing file: ' + this.file())
    }
    return value
  }

  private refresh(): void {
    // The file is tiny, so comparing its content is exact; timestamps can be too coarse to notice
    // two writes of the same size. A missing or unreadable file keeps the in-memory state.
    const text = this.readText()
    if (text === undefined || text === this.loadedText) return
    const loaded = this.parseState(text)
    const previous = new Map<string, StoredMachine>(this.state.machines.map(machine => [machine.id, machine] as const))
    const now = this.now()
    this.state = {
      codes: loaded.codes,
      machines: loaded.machines.map(machine => {
        const known = previous.get(machine.id)
        // A revocation that could not be saved earlier must survive reading older file contents.
        const revokedAt = machine.revokedAt ??
          (this.unsavedRevocations.has(machine.id) ? known?.revokedAt ?? now : undefined)
        const next: StoredMachine = { ...machine }
        if (known?.lastSeenAt !== undefined) next.lastSeenAt = known.lastSeenAt
        if (revokedAt !== undefined) next.revokedAt = revokedAt
        return next
      }),
    }
    this.loadedText = text
  }

  private file(): string {
    return join(this.directory!, 'laptop-pairings.json')
  }

  private commit(next: PairingState): void {
    const text = JSON.stringify(next)
    if (this.directory) {
      this.protectDirectory(this.directory)
      const destination = this.file()
      const temporary = destination + '.' + randomBytes(8).toString('hex') + '.tmp'
      try {
        writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        renameSync(temporary, destination)
      } finally {
        try { unlinkSync(temporary) } catch { /* renamed, or never created */ }
      }
      this.loadedText = text
    }
    this.state = next
    this.unsavedRevocations.clear()
  }

  private pendingCodes(): StoredCode[] {
    const now = this.now()
    return this.state.codes.filter(code => code.expiresAt > now)
  }

  /** Returns the plaintext code exactly once; the host shows it to the user. */
  createPairingCode(): { code: string; expiresAt: number } {
    this.refresh()
    const pending = this.pendingCodes()
    if (pending.length >= MAX_PENDING_CODES) {
      throw new LaptopPairingError(429, 'Too many pending pairing codes. Wait for them to expire or restart pairing.')
    }
    const raw = randomBytes(6).toString('hex').toUpperCase()
    const expiresAt = this.now() + CODE_TTL_MS
    this.commit({ ...this.state, codes: [...pending, { codeHash: sha256(raw), expiresAt }] })
    return { code: raw.match(/.{4}/g)!.join('-'), expiresAt }
  }

  /** Consumes a one-time code and issues a token. The token is returned once. */
  redeem(code: string, displayName: string): { machine: LaptopMachine; token: string } {
    this.refresh()
    const now = this.now()
    this.failedRedeems = this.failedRedeems.filter(time => now - time < FAILED_WINDOW_MS)
    if (this.failedRedeems.length >= MAX_FAILED_REDEEMS) {
      throw new LaptopPairingError(429, 'Too many failed pairing attempts. Try again later.')
    }
    const name = typeof displayName === 'string' ? displayName.trim() : ''
    if (!DISPLAY_NAME.test(name)) {
      throw new LaptopPairingError(400, 'displayName must be 1-60 characters: letters, numbers, spaces and . _ - ( ) only.')
    }
    const hash = typeof code === 'string' && code.length <= 40 ? sha256(normalizeCode(code)) : ''
    const pending = this.pendingCodes()
    const match = hash ? pending.find(item => safeEqualHex(item.codeHash, hash)) : undefined
    if (!match) {
      this.failedRedeems.push(now)
      throw new LaptopPairingError(401, 'Invalid or expired pairing code.')
    }
    if (this.state.machines.filter(m => !m.revokedAt).length >= MAX_ACTIVE_MACHINES) {
      throw new LaptopPairingError(409, 'Maximum number of paired laptops reached. Revoke one first.')
    }
    const token = randomBytes(32).toString('base64url')
    const machine: StoredMachine = {
      id: 'laptop-' + randomBytes(6).toString('hex'),
      displayName: name,
      createdAt: now,
      tokenHash: sha256(token),
    }
    // Persist first: if saving fails, the code stays usable and no token escapes.
    this.commit({
      machines: [...this.state.machines, machine],
      codes: pending.filter(item => item !== match),
    })
    return { machine: publicMachine(machine), token }
  }

  authenticate(token: unknown): LaptopMachine | undefined {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return undefined
    this.refresh()
    const hash = sha256(token)
    const machine = this.state.machines.find(item => !item.revokedAt && safeEqualHex(item.tokenHash, hash))
    if (!machine) return undefined
    machine.lastSeenAt = this.now()
    return publicMachine(machine)
  }

  revoke(machineId: string): boolean {
    try {
      return this.revokeAndSave(machineId)
    } catch (error) {
      // Fail closed: the token stops working now even if the change could not be saved.
      const machine = this.state.machines.find(item => item.id === machineId && !item.revokedAt)
      if (machine) machine.revokedAt = this.now()
      this.unsavedRevocations.add(machineId)
      throw new LaptopPairingError(
        500,
        'The laptop was revoked in memory, but saving that change failed; it could become valid again after a restart. ' +
          (error instanceof Error ? error.message : String(error)),
      )
    }
  }

  private revokeAndSave(machineId: string): boolean {
    this.refresh()
    if (this.unsavedRevocations.has(machineId)) {
      // Already revoked in memory: retry saving that state instead of treating it as unknown.
      this.commit(this.state)
      return true
    }
    const machine = this.state.machines.find(item => item.id === machineId && !item.revokedAt)
    if (!machine) return false
    const revokedAt = this.now()
    this.commit({
      ...this.state,
      machines: this.state.machines.map(item => item === machine ? { ...item, revokedAt } : item),
    })
    return true
  }

  list(): LaptopMachine[] {
    this.refresh()
    return this.state.machines.map(publicMachine)
  }
}
