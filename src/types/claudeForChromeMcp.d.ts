// Ambient declaration for @ant/claude-for-chrome-mcp, a private package that is not published
// to npm and is stubbed by scripts/build.ts. The shapes below are derived from how the package
// is actually used in src/utils/claudeInChrome, src/skills/bundled and src/services/mcp/client.ts.
//
// Keep this file free of top-level import/export: that keeps it a global script, so that
// `declare module` defines the module instead of trying to augment one that does not exist.

declare module '@ant/claude-for-chrome-mcp' {
  import type { Server } from '@modelcontextprotocol/sdk/server/index.js'

  export type PermissionMode =
    | 'ask'
    | 'skip_all_permission_checks'
    | 'follow_a_plan'

  export interface Logger {
    silly(message: string, ...args: unknown[]): void
    debug(message: string, ...args: unknown[]): void
    info(message: string, ...args: unknown[]): void
    warn(message: string, ...args: unknown[]): void
    error(message: string, ...args: unknown[]): void
  }

  export interface ClaudeForChromeBridgeConfig {
    url: string
    getUserId: () => Promise<string | undefined>
    getOAuthToken: () => Promise<string>
    devUserId?: string
  }

  export interface ClaudeForChromeContext {
    serverName: string
    logger: Logger
    socketPath: string
    getSocketPaths: () => string[]
    clientTypeId: string
    onAuthenticationError: () => void
    onToolCallDisconnected: () => string
    onExtensionPaired: (deviceId: string, name: string) => void
    getPersistedDeviceId: () => string | undefined
    bridgeConfig?: ClaudeForChromeBridgeConfig
    initialPermissionMode?: PermissionMode
    trackEvent?: (
      eventName: string,
      metadata?: Record<string, unknown> | null,
    ) => void
  }

  export const BROWSER_TOOLS: ReadonlyArray<{ readonly name: string }>

  export function createClaudeForChromeMcpServer(
    context: ClaudeForChromeContext,
  ): Server
}
