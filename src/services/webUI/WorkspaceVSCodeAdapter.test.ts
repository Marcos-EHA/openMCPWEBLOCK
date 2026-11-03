import { describe, expect, mock, test } from 'bun:test'
import type { LocalInstance } from '../localInstances/LocalInstanceManager.js'

mock.module('../localInstances/LocalInstanceManager.js', () => ({
  getLocalInstanceManager: () => {
    throw new Error('The adapter test must provide its own instance manager.')
  },
}))
mock.module('../../utils/ide.js', () => ({
  getVSCodeIDECommand: async () => 'code',
}))

const { adaptDetectedVSCodeInstance, getWorkspaceVSCodeAdaptationMode } =
  await import('./WorkspaceVSCodeAdapter.js')

const instance: LocalInstance = {
  id: 'local-vscode-test',
  platformId: 'vscode',
  platformName: 'VS Code',
  status: 'ready',
  workspaceWorker: false,
  attached: true,
  createdAt: Date.now(),
}

describe('adaptDetectedVSCodeInstance', () => {
  test('installs the extension and requests a fresh VS Code window without closing existing windows', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    let discovered = false
    let versionChecks = 0
    const result = await adaptDetectedVSCodeInstance(instance.id, 'temporary', {
      manager: {
        async discoverRunningInstances() {
          discovered = true
          return [instance]
        },
        getInstance(id) {
          return id === instance.id ? instance : undefined
        },
      },
      async getCommand() {
        return 'code'
      },
      findVsix() {
        return 'workspace-join.vsix'
      },
      getExtensionVersion() {
        return '0.1.10'
      },
      async exec(file, args) {
        calls.push({ file, args })
        if (args[0] === '--list-extensions') {
          versionChecks++
          return {
            stdout: versionChecks === 1
              ? 'openmcp.openmcp-workspace-join@0.1.6\r\n'
              : 'openmcp.openmcp-workspace-join@0.1.10\r\n',
            stderr: '',
            code: 0,
          }
        }
        return { stdout: '', stderr: '', code: 0 }
      },
    })

    expect(discovered).toBe(true)
    expect(calls).toEqual([
      { file: 'code', args: ['--list-extensions', '--show-versions'] },
      { file: 'code', args: ['--force', '--install-extension', 'workspace-join.vsix'] },
      { file: 'code', args: ['--list-extensions', '--show-versions'] },
      { file: 'code', args: ['--new-window'] },
    ])
    expect(result).toEqual({
      instanceId: instance.id,
      extensionId: 'openmcp.openmcp-workspace-join',
      alreadyInstalled: true,
      installedVersion: '0.1.6',
      targetVersion: '0.1.10',
      verifiedInstalledVersion: '0.1.10',
      activationWindowRequested: true,
      mode: 'temporary',
    })
    expect(getWorkspaceVSCodeAdaptationMode()).toEqual({ mode: 'temporary' })
  })

  test('reports a failure to open the activation window instead of claiming success', async () => {
    const calls: string[][] = []
    let versionChecks = 0
    await expect(adaptDetectedVSCodeInstance(instance.id, 'permanent', {
      manager: {
        async discoverRunningInstances() {
          return [instance]
        },
        getInstance() {
          return instance
        },
      },
      async getCommand() {
        return 'code'
      },
      findVsix() {
        return 'workspace-join.vsix'
      },
      getExtensionVersion() {
        return '0.1.10'
      },
      async exec(_file, args) {
        calls.push(args)
        if (args[0] === '--list-extensions') {
          versionChecks++
          return { stdout: 'openmcp.openmcp-workspace-join@0.1.10', stderr: '', code: 0 }
        }
        if (args[0] === '--new-window') {
          return { stdout: '', stderr: 'window launch failed', code: 1 }
        }
        return { stdout: '', stderr: '', code: 0 }
      },
    })).rejects.toThrow('VS Code no pudo abrir una ventana nueva')

    expect(calls.at(-1)).toEqual(['--new-window'])
  })

  test('does not open a new window when the CLI profile did not install the requested version', async () => {
    const calls: string[][] = []
    let versionChecks = 0
    await expect(adaptDetectedVSCodeInstance(instance.id, 'permanent', {
      manager: {
        async discoverRunningInstances() { return [instance] },
        getInstance() { return instance },
      },
      async getCommand() { return 'code' },
      findVsix() { return 'workspace-join.vsix' },
      getExtensionVersion() { return '0.1.10' },
      async exec(_file, args) {
        calls.push(args)
        if (args[0] === '--list-extensions') {
          versionChecks++
          return {
            stdout: versionChecks === 1 ? '' : 'openmcp.openmcp-workspace-join@0.1.8',
            stderr: '',
            code: 0,
          }
        }
        return { stdout: '', stderr: '', code: 0 }
      },
    })).rejects.toThrow(/no confirmó OpenMCP Workspace Join 0\.1\.10/)

    expect(calls.at(-1)).toEqual(['--list-extensions', '--show-versions'])
  })

})
