import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { LaptopGatewayError, type LaptopGateway } from '../collaboration/LaptopGateway.js'
import { LaptopPairingError, type LaptopPairingStore } from '../collaboration/LaptopPairingStore.js'

/**
 * Separate, opt-in listener for remote laptops. It serves ONLY one-time pairing and
 * token-authenticated laptop routes: no Web UI, no WebSocket, no CORS, no status or control
 * routes. The main Web UI stays on loopback, so a laptop can never reach more than these routes.
 * Traffic is plain HTTP: use a trusted LAN, a VPN, or an SSH tunnel to a loopback listener.
 */

export const DEFAULT_LAPTOP_PORT = 3017
const MAX_BODY_BYTES = 64 * 1024
const BEARER = /^Bearer ([A-Za-z0-9_-]{20,200})$/
const MIN_CIDR_PREFIX = 16

export interface AllowRule { base: number; mask: number }
export type LaptopServerConfig =
  | { enabled: false }
  | { enabled: true; host: string; port: number; allowedClients: string[] }
export interface LaptopServerOptions {
  host: string
  port: number
  /** IPv4 addresses or CIDR ranges (prefix /16 to /32). Required unless the host is loopback. */
  allowedClients?: string[]
  /** Test seam; defaults to the socket address. Forwarding headers are never trusted. */
  resolveClientAddress?: (req: IncomingMessage) => string | undefined
}
type RouteHandler = (token: string | undefined, body: Record<string, unknown>) => unknown

export function ipv4ToNumber(ip: string): number {
  return ip.split('.').reduce((total, part) => total * 256 + Number(part), 0)
}

/** Strips the IPv4-mapped IPv6 prefix; returns undefined when the value is not an IP literal. */
export function normalizeAddress(address: string | undefined): string | undefined {
  if (!address) return undefined
  const lower = address.toLowerCase()
  const plain = lower.startsWith('::ffff:') && isIP(lower.slice(7)) === 4 ? lower.slice(7) : lower
  return isIP(plain) === 0 ? undefined : plain
}

export function isLoopbackAddress(address: string | undefined): boolean {
  const ip = normalizeAddress(address)
  if (!ip) return false
  return ip === '::1' || (isIP(ip) === 4 && ip.startsWith('127.'))
}

export function isPrivateIPv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false
  const [a = 0, b = 0] = ip.split('.').map(Number)
  return a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
}

export function parseAllowRules(entries: string[]): AllowRule[] {
  return entries.map(raw => {
    const entry = raw.trim()
    const [address = '', prefixText, ...extra] = entry.split('/')
    const bad = (why: string): Error => new Error(`Invalid allowed client '${entry}': ${why}`)
    if (extra.length > 0 || isIP(address) !== 4) {
      throw bad('use an IPv4 address or range such as 192.168.1.50 or 192.168.1.0/24.')
    }
    if (prefixText !== undefined && !/^[0-9]{1,2}$/.test(prefixText)) throw bad('the prefix must be a number.')
    const prefix = prefixText === undefined ? 32 : Number(prefixText)
    if (prefix < MIN_CIDR_PREFIX || prefix > 32) {
      throw bad(`the prefix must be between /${MIN_CIDR_PREFIX} and /32; list narrower ranges instead.`)
    }
    const mask = (0xffffffff << (32 - prefix)) >>> 0
    return { base: (ipv4ToNumber(address) & mask) >>> 0, mask }
  })
}

/** Refuses wildcard, public and IPv6 LAN addresses so the listener cannot face the Internet by mistake. */
export function assertSafeBindHost(host: string): void {
  if (isIP(host) === 0) {
    throw new Error('The laptop listener host must be an IP address of one interface of this computer.')
  }
  if (host === '0.0.0.0' || host === '::') {
    throw new Error('The laptop listener cannot use a wildcard address; use the specific private address to open.')
  }
  if (!isLoopbackAddress(host) && !isPrivateIPv4(host)) {
    throw new Error('The laptop listener host must be loopback or a private IPv4 address (10.x, 172.16-31.x, 192.168.x, 169.254.x or 100.64-127.x); public and IPv6 LAN addresses are refused.')
  }
}

/** Fails closed: a missing or unparseable address is never allowed. */
export function isClientAllowed(address: string | undefined, bindHost: string, rules: AllowRule[]): boolean {
  const ip = normalizeAddress(address)
  if (!ip) return false
  if (isLoopbackAddress(bindHost)) return isLoopbackAddress(ip)
  if (isIP(ip) !== 4) return false
  const value = ipv4ToNumber(ip)
  return rules.some(rule => ((value & rule.mask) >>> 0) === rule.base)
}

/** Disabled unless OPENMCP_LAPTOP_HOST is set. Invalid settings throw instead of widening access. */
export function resolveLaptopServerConfig(env: Record<string, string | undefined>): LaptopServerConfig {
  const host = env.OPENMCP_LAPTOP_HOST?.trim()
  if (!host) return { enabled: false }
  assertSafeBindHost(host)
  const portText = env.OPENMCP_LAPTOP_PORT?.trim()
  if (portText && !/^[0-9]{1,5}$/.test(portText)) {
    throw new Error('OPENMCP_LAPTOP_PORT must be an integer between 1 and 65535.')
  }
  const port = portText ? Number(portText) : DEFAULT_LAPTOP_PORT
  if (port < 1 || port > 65535) throw new Error('OPENMCP_LAPTOP_PORT must be an integer between 1 and 65535.')
  const allowedClients = (env.OPENMCP_LAPTOP_ALLOW ?? '').split(',').map(item => item.trim()).filter(Boolean)
  parseAllowRules(allowedClients)
  if (!isLoopbackAddress(host) && allowedClients.length === 0) {
    throw new Error('OPENMCP_LAPTOP_ALLOW must list the laptop IPs or ranges allowed to connect when the host is not loopback.')
  }
  return { enabled: true, host, port, allowedClients }
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0)
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(new LaptopGatewayError(413, 'Request body is too large.'))
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        if (!tooLarge) {
          tooLarge = true
          chunks.length = 0
          reject(new LaptopGatewayError(413, 'Request body is too large.'))
        }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) return
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
        resolve(value as Record<string, unknown>)
      } catch {
        reject(new LaptopGatewayError(400, 'Body must be a JSON object.'))
      }
    })
    req.on('error', reject)
  })
}

export class LaptopServer {
  private server: Server | null = null
  private readonly rules: AllowRule[]
  private readonly routes: Map<string, RouteHandler>

  constructor(
    gateway: LaptopGateway,
    private readonly store: LaptopPairingStore,
    private readonly options: LaptopServerOptions,
  ) {
    assertSafeBindHost(options.host)
    this.rules = parseAllowRules(options.allowedClients ?? [])
    if (!isLoopbackAddress(options.host) && this.rules.length === 0) {
      throw new Error('A laptop listener outside loopback requires an explicit allowed-clients list.')
    }
    // Each route maps explicit fields only, so unexpected body keys never reach the gateway.
    this.routes = new Map<string, RouteHandler>([
      ['/api/laptop/join', (token, b) => gateway.join(token, {
        instanceName: b.instanceName, provider: b.provider, capabilities: b.capabilities,
      })],
      ['/api/laptop/heartbeat', (token, b) => gateway.heartbeat(token, b.instanceName)],
      ['/api/laptop/presence', (token, b) => gateway.presence(token, {
        instanceName: b.instanceName, status: b.status, activity: b.activity,
      })],
      ['/api/laptop/disconnect', (token, b) => gateway.disconnect(token, b.instanceName)],
      ['/api/laptop/message', (token, b) => gateway.postMessage(token, {
        instanceName: b.instanceName, text: b.text,
      })],
      ['/api/laptop/claim', (token, b) => gateway.claim(token, {
        opId: b.opId, instanceName: b.instanceName,
      })],
      ['/api/laptop/complete', (token, b) => gateway.complete(token, {
        opId: b.opId, instanceName: b.instanceName, taskId: b.taskId, response: b.response, error: b.error,
      })],
      ['/api/laptop/in-progress', (token, b) => gateway.inProgress(token, b.instanceName)],
    ])
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers,
      })
      res.end(JSON.stringify(body))
    }
    try {
      const address = this.options.resolveClientAddress
        ? this.options.resolveClientAddress(req)
        : req.socket.remoteAddress
      if (!isClientAllowed(address, this.options.host, this.rules)) {
        send(403, { error: 'This client address is not allowed.' })
        return
      }
      const pathname = (req.url ?? '/').split('?')[0] ?? '/'
      const isPairing = pathname === '/api/laptop/pair'
      const route = this.routes.get(pathname)
      if (!isPairing && !route) {
        send(404, { error: 'Not found.' })
        return
      }
      if (req.method !== 'POST') {
        send(405, { error: 'Only POST is supported.' }, { Allow: 'POST' })
        return
      }
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        send(415, { error: 'Content-Type must be application/json.' })
        return
      }
      const body = await readJsonBody(req)
      if (isPairing) {
        if (typeof body.code !== 'string' || typeof body.displayName !== 'string') {
          throw new LaptopGatewayError(400, 'code and displayName are required strings.')
        }
        // The token is returned exactly once and is never logged.
        const { machine, token } = this.store.redeem(body.code, body.displayName)
        send(200, { machineId: machine.id, displayName: machine.displayName, token })
        return
      }
      const authorization = req.headers.authorization
      const match = typeof authorization === 'string' ? BEARER.exec(authorization) : null
      send(200, route!(match?.[1], body))
    } catch (error) {
      if (error instanceof LaptopGatewayError || error instanceof LaptopPairingError) {
        send(error.status, { error: error.message })
        return
      }
      console.error('[LaptopServer] Unexpected error:', error)
      send(500, { error: 'Internal error.' })
    }
  }

  async start(): Promise<void> {
    if (this.server) return
    const server = createServer((req, res) => { void this.handle(req, res) })
    server.requestTimeout = 15_000
    server.headersTimeout = 10_000
    server.maxHeadersCount = 50
    server.maxConnections = 64
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.options.port, this.options.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
  }

  stop(): void {
    const server = this.server
    this.server = null
    if (!server) return
    server.close()
    const closeAll = (server as unknown as { closeAllConnections?: () => void }).closeAllConnections
    closeAll?.call(server)
  }

  getListeningPort(): number {
    const address = this.server?.address()
    return address && typeof address === 'object' ? address.port : this.options.port
  }

  status(): { listening: boolean; host: string; port: number; allowedClients: string[] } {
    return {
      listening: this.server !== null,
      host: this.options.host,
      port: this.getListeningPort(),
      allowedClients: [...(this.options.allowedClients ?? [])],
    }
  }
}
