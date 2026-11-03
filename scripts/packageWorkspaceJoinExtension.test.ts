import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strFromU8, unzipSync } from 'fflate'
import { packageWorkspaceJoinExtension } from './packageWorkspaceJoinExtension.js'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('OpenMCP Workspace Join VSIX packaging', () => {
  test('creates an installable VSIX with the extension manifest and runtime files', async () => {
    const extensionDirectory = fileURLToPath(
      new URL('../vscode-extension/openmcp-workspace-join/', import.meta.url),
    )
    const outputDirectory = mkdtempSync(join(tmpdir(), 'openmcp-vsix-test-'))
    temporaryDirectories.push(outputDirectory)
    const outputPath = join(outputDirectory, 'openmcp-workspace-join.vsix')

    await packageWorkspaceJoinExtension(extensionDirectory, outputPath)

    const packageFile = readFileSync(outputPath)
    const contents = unzipSync(packageFile)
    expect(Object.keys(contents).sort()).toEqual([
      '[Content_Types].xml',
      'extension.vsixmanifest',
      'extension/README.md',
      'extension/extension.js',
      'extension/join-flow.js',
      'extension/mcp-client.js',
      'extension/package.json',
    ])
    const manifest = JSON.parse(strFromU8(contents['extension/package.json']))
    expect(manifest.name).toBe('openmcp-workspace-join')
    expect(manifest.version).toBe('0.1.10')
    expect(manifest.activationEvents).toContain('onStartupFinished')
    expect(manifest.contributes.commands).toContainEqual({
      command: 'openmcp-workspace-join.retry',
      title: 'OpenMCP Workspace: Connect or Retry',
    })
    expect(strFromU8(contents['extension.vsixmanifest'])).toContain('Id="openmcp-workspace-join"')
    expect(strFromU8(contents['extension/extension.js'])).toContain('openmcp_join_workspace')
    expect(strFromU8(contents['extension/join-flow.js'])).toContain('/api/workspace/mcp-endpoint')
    expect(strFromU8(contents['extension/mcp-client.js'])).toContain('StreamableHTTPClientTransport')
  })
})
