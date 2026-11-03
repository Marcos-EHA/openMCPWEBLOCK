import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WorkspaceMCPAccessError,
  WorkspaceMCPAccessStore,
  type WorkspaceMCPCapability,
} from './WorkspaceMCPAccessStore.js'

describe('WorkspaceMCPAccessStore', () => {
  const directories: string[] = []
  const createStore = (now: () => number = Date.now) => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-access-'))
    directories.push(directory)
    return new WorkspaceMCPAccessStore(directory, now)
  }

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  test('issues a one-time invitation with the selected permissions and a revocable token', () => {
    const store = createStore()
    const capabilities: WorkspaceMCPCapability[] = ['workspace.read', 'workspace.collaborate']
    const invite = store.createInvite(capabilities)
    const { access, token } = store.redeem(invite.code, {
      participantId: 'vscode-copilot',
      provider: 'vscode',
      displayName: 'Copilot',
    })

    expect(access.capabilities).toEqual(capabilities)
    expect(store.authenticate(token)?.participantId).toBe('vscode-copilot')
    expect(() => store.redeem(invite.code, {
      participantId: 'another-agent',
      provider: 'cursor',
      displayName: 'Cursor',
    })).toThrow(/Invalid or expired/)
    expect(store.revoke('vscode-copilot')).toBe(true)
    expect(store.authenticate(token)).toBeUndefined()
    expect(store.list()[0]?.revokedAt).toBeDefined()
  })

  test('issues approved access directly without consuming or replacing an invitation', () => {
    const store = createStore()
    const invite = store.createInvite(['workspace.collaborate'])
    const issued = store.createAccess({
      participantId: 'approved-agent',
      provider: 'vscode-copilot',
      displayName: 'Approved agent',
    }, ['workspace.read'])

    expect(issued.access.capabilities).toEqual(['workspace.read'])
    expect(store.authenticate(issued.token)?.participantId).toBe('approved-agent')
    expect(store.hasPendingInvites()).toBe(true)
    expect(store.redeem(invite.code, {
      participantId: 'manual-invite-agent',
      provider: 'claude-code',
      displayName: 'Manual invite agent',
    }).access.capabilities).toEqual(['workspace.collaborate'])
  })

  test('prevents a second join request for an active participant grant', () => {
    const store = createStore()
    store.createAccess({
      participantId: 'vscode-copilot',
      provider: 'vscode-copilot',
      displayName: 'Copilot in VS Code',
    }, ['workspace.read'])

    expect(() => store.assertNoActiveAccess('vscode-copilot'))
      .toThrow('The token is held by the client that completed pairing')
  })

  test('updates permissions on active access without rotating its token', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-access-update-'))
    directories.push(directory)
    const store = new WorkspaceMCPAccessStore(directory)
    const issued = store.createAccess({
      participantId: 'vscode-copilot',
      provider: 'vscode-copilot',
      displayName: 'Copilot in VS Code',
    }, ['workspace.read'])

    const updated = store.updateCapabilities('vscode-copilot', [
      'workspace.read',
      'instances.inspect',
    ])

    expect(updated?.capabilities).toEqual(['workspace.read', 'instances.inspect'])
    expect(store.authenticate(issued.token)?.capabilities).toEqual(['workspace.read', 'instances.inspect'])
    expect(new WorkspaceMCPAccessStore(directory).authenticate(issued.token)?.capabilities)
      .toEqual(['workspace.read', 'instances.inspect'])
  })

  test('requires at least one valid permission and ignores revoked access', () => {
    const store = createStore()
    const issued = store.createAccess({
      participantId: 'vscode-copilot',
      provider: 'vscode-copilot',
      displayName: 'Copilot in VS Code',
    }, ['workspace.read'])

    expect(() => store.updateCapabilities('vscode-copilot', []))
      .toThrow('Choose at least one supported Workspace permission.')
    expect(() => store.updateCapabilities('vscode-copilot', ['invalid' as WorkspaceMCPCapability]))
      .toThrow('Choose at least one supported Workspace permission.')
    store.revoke('vscode-copilot')
    expect(store.updateCapabilities('vscode-copilot', ['instances.inspect'])).toBeUndefined()
    expect(store.authenticate(issued.token)).toBeUndefined()
  })

  test('expires temporary access and treats it as inactive after its deadline', () => {
    let now = 1000
    const store = createStore(() => now)
    const { access, token } = store.createAccess({
      participantId: 'safe-mode-agent',
      provider: 'vscode-copilot',
      displayName: 'Safe Mode agent',
    }, ['workspace.safe_read'], { expiresAt: 2000 })

    expect(access.expiresAt).toBe(2000)
    expect(store.authenticate(token)?.capabilities).toEqual(['workspace.safe_read'])
    now = 2000
    expect(store.authenticate(token)).toBeUndefined()
    const next = store.createAccess({
      participantId: 'safe-mode-agent',
      provider: 'vscode-copilot',
      displayName: 'Safe Mode agent',
    }, ['workspace.safe_read'], { expiresAt: 3000 })
    expect(next.access.expiresAt).toBe(3000)
  })

  test('expires invitations and limits invalid redemption attempts', () => {
    let now = 1000
    const store = createStore(() => now)
    const expired = store.createInvite(['workspace.read'])
    expect(store.hasPendingInvites()).toBe(true)
    expect(store.latestPendingInviteExpiry()).toBe(now + 10 * 60_000)
    now += 10 * 60_000
    expect(store.hasPendingInvites()).toBe(false)
    expect(store.latestPendingInviteExpiry()).toBeUndefined()
    expect(() => store.redeem(expired.code, {
      participantId: 'agent',
      provider: 'vscode',
      displayName: 'Agent',
    })).toThrow(WorkspaceMCPAccessError)
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        store.redeem('not-a-code', {
          participantId: 'agent',
          provider: 'vscode',
          displayName: 'Agent',
        })
      } catch { /* expected invalid-code response */ }
    }
    expect(() => store.redeem('not-a-code', {
      participantId: 'agent',
      provider: 'vscode',
      displayName: 'Agent',
    })).toThrow(/Too many invalid invitation attempts/)
  })

  test('a new invitation replaces prior unused codes instead of accumulating them', () => {
    let now = 1000
    const store = createStore(() => now)
    const first = store.createInvite(['workspace.read'])
    now += 1000
    const replacement = store.createInvite(['workspace.collaborate'])

    expect(store.latestPendingInviteExpiry()).toBe(replacement.expiresAt)
    expect(() => store.redeem(first.code, {
      participantId: 'old-invite-client',
      provider: 'vscode-copilot',
      displayName: 'Old invite client',
    })).toThrow(/Invalid or expired/)
    expect(store.redeem(replacement.code, {
      participantId: 'current-invite-client',
      provider: 'vscode-copilot',
      displayName: 'Current invite client',
    }).access.capabilities).toEqual(['workspace.collaborate'])
    expect(store.hasPendingInvites()).toBe(false)
  })

  test('does not expose plaintext tokens in its persistent file and reloads grants', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-access-persist-'))
    directories.push(directory)
    const store = new WorkspaceMCPAccessStore(directory)
    const invite = store.createInvite(['workspace.read'])
    const { token } = store.redeem(invite.code, {
      participantId: 'antigravity-agent',
      provider: 'antigravity',
      displayName: 'Gemini',
    })
    const saved = readFileSync(join(directory, 'access.json'), 'utf8')
    expect(saved).not.toContain(token)
    expect(new WorkspaceMCPAccessStore(directory).authenticate(token)?.capabilities).toEqual(['workspace.read'])
    expect(readFileSync(join(directory, '.gitignore'), 'utf8')).toBe('*\n')
  })

  test('refuses to create access records in an unprotected directory', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-access-unsafe-'))
    directories.push(directory)
    writeFileSync(join(directory, '.gitignore'), '*.log\n')
    expect(() => new WorkspaceMCPAccessStore(directory)).toThrow(/not protected from git/)
    expect(existsSync(join(directory, 'access.json'))).toBe(false)
  })

  test('rejects duplicate active participant IDs without consuming the invitation', () => {
    const store = createStore()
    const first = store.createInvite(['workspace.read'])
    store.redeem(first.code, {
      participantId: 'agent-one',
      provider: 'vscode',
      displayName: 'Agent',
    })
    const next = store.createInvite(['workspace.collaborate'])
    expect(() => store.redeem(next.code, {
      participantId: 'agent-one',
      provider: 'vscode',
      displayName: 'Agent',
    })).toThrow(/already has active/)
    expect(store.redeem(next.code, {
      participantId: 'agent-two',
      provider: 'vscode',
      displayName: 'Agent 2',
    }).access.capabilities).toEqual(['workspace.collaborate'])
  })

  test('persists an exact conversation link and removes it when unlinked', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-access-link-'))
    directories.push(directory)
    const store = new WorkspaceMCPAccessStore(directory)
    const invite = store.createInvite(['conversations.read'])
    store.redeem(invite.code, {
      participantId: 'antigravity-reviewer',
      provider: 'antigravity',
      displayName: 'Reviewer',
    })
    const link = {
      instanceId: 'local-antigravity-1',
      conversationId: 'chat-123',
      platformId: 'antigravity',
      title: 'Selected chat',
      model: 'Gemini 3.8 Flash',
    }
    expect(store.linkConversation('antigravity-reviewer', link)?.linkedConversation).toEqual(link)
    const reloaded = new WorkspaceMCPAccessStore(directory)
    expect(reloaded.list()[0]?.linkedConversation).toEqual(link)
    expect(reloaded.linkConversation('antigravity-reviewer', undefined)?.linkedConversation).toBeUndefined()
  })

  test('fails closed in memory if a revocation cannot be saved', () => {
    const directory = mkdtempSync(join(tmpdir(), 'workspace-mcp-access-revoke-'))
    directories.push(directory)
    const store = new WorkspaceMCPAccessStore(directory)
    const invite = store.createInvite(['workspace.read'])
    const { access, token } = store.redeem(invite.code, {
      participantId: 'agent-to-revoke',
      provider: 'vscode',
      displayName: 'Agent',
    })
    rmSync(directory, { recursive: true, force: true })
    expect(() => store.revoke(access.participantId)).toThrow(/blocked in memory/)
    expect(store.authenticate(token)).toBeUndefined()
  })
})
