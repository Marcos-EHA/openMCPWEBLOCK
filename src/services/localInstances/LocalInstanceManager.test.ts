import { describe, expect, test } from 'bun:test'
import { LocalInstanceManager } from './LocalInstanceManager.js'
import type { LocalPlatform } from '../../utils/localPlatforms.js'

describe('LocalInstanceManager process discovery', () => {
  test('recognizes an already-open Antigravity process without registering it as a worker', async () => {
    const manager = new LocalInstanceManager(async platform =>
      platform.id === 'antigravity' ? { pid: 4321, name: 'Antigravity.exe' } : undefined,
    )
    const events: string[] = []
    manager.subscribe(event => {
      if (event.type === 'instance-created') events.push(event.instance.id)
    })

    const firstScan = await manager.discoverRunningInstances()
    const antigravity = firstScan.find(instance => instance.platformId === 'antigravity')

    expect(antigravity).toMatchObject({
      pid: 4321,
      status: 'ready',
      attached: true,
      workspaceWorker: false,
    })
    expect(events).toEqual([antigravity!.id])

    const secondScan = await manager.discoverRunningInstances()
    expect(secondScan.filter(instance => instance.platformId === 'antigravity')).toHaveLength(1)
    expect(events).toHaveLength(1)
  })

  test('discovers and labels an already-open VS Code process as attached, not Workspace-launched', async () => {
    const manager = new LocalInstanceManager(async platform =>
      platform.id === 'vscode' ? { pid: 9876, name: 'Code.exe' } : undefined,
    )

    const instances = await manager.discoverRunningInstances()

    expect(instances.find(instance => instance.platformId === 'vscode')).toMatchObject({
      pid: 9876,
      status: 'ready',
      attached: true,
      workspaceWorker: false,
    })
  })

  test('does not treat a Claude Code process as Claude Desktop', async () => {
    const manager = new LocalInstanceManager(async (platform: LocalPlatform) =>
      platform.id === 'claude-desktop' || platform.id === 'claude-code'
        ? { pid: 5678, name: 'claude.exe' }
        : undefined,
    )

    const instances = await manager.discoverRunningInstances()

    expect(instances).toHaveLength(0)
  })

  test('marks a cached ready instance stopped after its process disappears', async () => {
    let running: { pid: number; name: string } | undefined = {
      pid: 4321,
      name: 'Antigravity.exe',
    }
    const manager = new LocalInstanceManager(async platform =>
      platform.id === 'antigravity' ? running : undefined,
    )
    const events: string[] = []
    manager.subscribe(event => {
      if (event.type === 'instance-updated') events.push(event.instance.status)
    })

    const firstScan = await manager.discoverRunningInstances()
    const instance = firstScan.find(item => item.platformId === 'antigravity')!
    running = undefined

    const secondScan = await manager.discoverRunningInstances()

    expect(secondScan.find(item => item.id === instance.id)).toMatchObject({
      status: 'stopped',
      pid: 4321,
    })
    expect(events).toEqual(['stopped'])
  })

  test('does not report success by reusing a ready record whose process is gone', async () => {
    let running: { pid: number; name: string } | undefined = {
      pid: 4321,
      name: 'Antigravity.exe',
    }
    const manager = new LocalInstanceManager(
      async platform => platform.id === 'antigravity' ? running : undefined,
      async platform => ({ ...platform, installed: false }),
    )
    const [staleInstance] = await manager.discoverRunningInstances()
    running = undefined

    const launched = await manager.launch('antigravity')

    expect(manager.getInstance(staleInstance!.id)?.status).toBe('stopped')
    expect(launched.id).not.toBe(staleInstance!.id)
    expect(launched.status).toBe('not-installed')
  })

  test('coalesces concurrent launches for the same local platform', async () => {
    let detectionCount = 0
    const manager = new LocalInstanceManager(
      async () => undefined,
      async platform => {
        detectionCount++
        return { ...platform, installed: false }
      },
    )

    const [first, second] = await Promise.all([
      manager.launch('antigravity'),
      manager.launch('antigravity'),
    ])

    expect(first).toBe(second)
    expect(detectionCount).toBe(1)
  })
})
