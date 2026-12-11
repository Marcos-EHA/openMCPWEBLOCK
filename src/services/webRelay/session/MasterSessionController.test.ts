import { describe, expect, mock, test } from 'bun:test'
import { createMasterSessionController } from './MasterSessionController.js'

describe('MasterSessionController', () => {
  const createController = (
    platformId: 'claude' | 'arena' | 'useai' = 'claude',
    extensionVersion?: string,
  ) => {
    const sequence: string[] = []
    const source = {
      id: 'test-master',
      name: 'Test Master',
      profileDir: 'master-session-test',
      debugPort: 9400,
      platformId,
      ...(extensionVersion ? { extensionVersion } : {}),
    }
    const ensureMasterSessionRunning = mock(async () => source.debugPort)
    const getPlatformUrl = mock(() => platformId === 'arena'
      ? 'https://arena.ai/text/direct?model_a=max'
      : platformId === 'useai'
        ? 'https://use.ai/es'
        : 'https://claude.ai/')
    const hasRestorablePlatformPage = mock(async () => false)
    const ensureSuperAssistantExtension = mock(async (
      _port: number,
      _platformId: string,
      _pageNavigationWillFollow?: boolean,
      _options?: { extensionVersion?: string },
    ) => {
      sequence.push('load-extension')
      return { extensionId: 'test-sa-extension', requiresPageReload: true }
    })
    const navigateRelayPage = mock(async () => { sequence.push('navigate') })
    const reloadPlatformPage = mock(async () => { sequence.push('reload-page') })
    const getMasterSessionStatus = mock(async () => {
      sequence.push('status')
      return {
        hasValidSession: platformId === 'claude',
        canConverse: platformId === 'arena' || platformId === 'useai',
      }
    })
    const prepareSuperAssistant = mock(async (_port: number, _platformId: string, _extensionId?: string) => {
      sequence.push('prepare-sa')
    })
    const controller = createMasterSessionController({
      ensureMasterSessionRunning,
      getMasterSessionSource: () => source,
      getPlatformUrl,
      hasRestorablePlatformPage,
      reloadPlatformPage,
      ensureSuperAssistantExtension,
      navigateRelayPage,
      getMasterSessionStatus,
      prepareSuperAssistant,
    })
    return {
      controller,
      source,
      ensureMasterSessionRunning,
      getPlatformUrl,
      hasRestorablePlatformPage,
      reloadPlatformPage,
      ensureSuperAssistantExtension,
      navigateRelayPage,
      getMasterSessionStatus,
      prepareSuperAssistant,
      sequence,
    }
  }

  test('prepares and verifies SuperAssistant for a default Master Session open', async () => {
    const deps = createController()

    const result = await deps.controller.openMasterSessionSource(deps.source.id)

    expect(deps.ensureMasterSessionRunning).toHaveBeenCalledWith(deps.source.id, {
      restorePreviousSession: false,
    })
    expect(deps.getPlatformUrl).toHaveBeenCalledWith(deps.source.platformId)
    expect(deps.sequence).toEqual(['load-extension', 'navigate', 'prepare-sa', 'status'])
    expect(deps.ensureSuperAssistantExtension).toHaveBeenCalledWith(
      deps.source.debugPort,
      deps.source.platformId,
      true,
    )
    expect(deps.navigateRelayPage).toHaveBeenCalledWith(deps.source.debugPort, 'https://claude.ai/')
    expect(deps.getMasterSessionStatus).toHaveBeenCalledWith(deps.source.id)
    expect(deps.prepareSuperAssistant).toHaveBeenCalledWith(
      deps.source.debugPort,
      deps.source.platformId,
      'test-sa-extension',
    )
    expect(result).toEqual({
      sourceId: deps.source.id,
      sourceName: deps.source.name,
      debugPort: deps.source.debugPort,
      authenticated: true,
      canConverse: false,
      superAssistantReady: true,
    })
  })

  test('prepares SuperAssistant before checking authentication or reporting success', async () => {
    const deps = createController()

    const result = await deps.controller.openMasterSessionSource(deps.source.id)

    expect(deps.prepareSuperAssistant).toHaveBeenCalledWith(
      deps.source.debugPort,
      deps.source.platformId,
      'test-sa-extension',
    )
    expect(deps.getMasterSessionStatus).toHaveBeenCalledWith(deps.source.id)
    expect(deps.sequence).toEqual(['load-extension', 'navigate', 'prepare-sa', 'status'])
    expect(result.superAssistantReady).toBe(true)
    expect(result.canConverse).toBe(false)
  })

  test('does not report the Master Session ready when SuperAssistant preparation fails', async () => {
    const deps = createController()
    deps.prepareSuperAssistant.mockRejectedValue(new Error('SA setup failed'))

    await expect(deps.controller.openMasterSessionSource(deps.source.id))
      .rejects.toThrow('SA setup failed')
    expect(deps.getMasterSessionStatus).not.toHaveBeenCalled()
  })

  test('opens a Master Session without preparing SuperAssistant when requested', async () => {
    const deps = createController()

    const result = await deps.controller.openMasterSessionSource(deps.source.id, {
      prepareSuperAssistant: false,
    })

    expect(deps.prepareSuperAssistant).not.toHaveBeenCalled()
    expect(deps.ensureSuperAssistantExtension).not.toHaveBeenCalled()
    expect(deps.getMasterSessionStatus).toHaveBeenCalledWith(deps.source.id)
    expect(result).toEqual({
      sourceId: deps.source.id,
      sourceName: deps.source.name,
      debugPort: deps.source.debugPort,
      authenticated: true,
      canConverse: false,
      superAssistantReady: false,
    })
  })

  test('preserves the previous platform tab when session restoration is enabled', async () => {
    const deps = createController()
    deps.hasRestorablePlatformPage.mockResolvedValue(true)
    deps.ensureSuperAssistantExtension.mockResolvedValue({
      extensionId: 'test-sa-extension',
      requiresPageReload: false,
    })

    const result = await deps.controller.openMasterSessionSource(deps.source.id, {
      resumePreviousConversation: true,
    })

    expect(deps.ensureMasterSessionRunning).toHaveBeenCalledWith(deps.source.id, {
      restorePreviousSession: true,
    })
    expect(deps.hasRestorablePlatformPage).toHaveBeenCalledWith(deps.source.debugPort, deps.source.platformId)
    expect(deps.ensureSuperAssistantExtension).toHaveBeenCalledWith(
      deps.source.debugPort,
      deps.source.platformId,
      false,
    )
    expect(deps.navigateRelayPage).not.toHaveBeenCalled()
    expect(deps.reloadPlatformPage).not.toHaveBeenCalled()
    expect(deps.prepareSuperAssistant).toHaveBeenCalledWith(
      deps.source.debugPort,
      deps.source.platformId,
      'test-sa-extension',
    )
    expect(deps.sequence).toEqual(['prepare-sa', 'status'])
    expect(result.superAssistantReady).toBe(true)
  })

  test('reloads a restored platform tab when the extension requires reinjection', async () => {
    const deps = createController('arena')
    deps.hasRestorablePlatformPage.mockResolvedValue(true)

    await deps.controller.openMasterSessionSource(deps.source.id, {
      resumePreviousConversation: true,
    })

    expect(deps.navigateRelayPage).not.toHaveBeenCalled()
    expect(deps.reloadPlatformPage).toHaveBeenCalledWith(deps.source.debugPort, 'arena')
    expect(deps.sequence).toEqual(['load-extension', 'reload-page', 'prepare-sa', 'status'])
    expect(deps.ensureSuperAssistantExtension).toHaveBeenCalledWith(
      deps.source.debugPort,
      'arena',
      false,
    )
  })

  test('ensures SuperAssistant when Chrome restores a platform tab for a fresh source', async () => {
    const deps = createController()
    deps.hasRestorablePlatformPage.mockResolvedValue(true)

    await deps.controller.openMasterSessionSource(deps.source.id)

    expect(deps.ensureSuperAssistantExtension).toHaveBeenCalledWith(
      deps.source.debugPort,
      deps.source.platformId,
      true,
    )
    expect(deps.navigateRelayPage).toHaveBeenCalledWith(deps.source.debugPort, 'https://claude.ai/')
    expect(deps.prepareSuperAssistant).toHaveBeenCalledWith(
      deps.source.debugPort,
      deps.source.platformId,
      'test-sa-extension',
    )
  })

  test('opens the platform home page when no restorable platform tab exists', async () => {
    const deps = createController()

    await deps.controller.openMasterSessionSource(deps.source.id, {
      resumePreviousConversation: true,
    })

    expect(deps.navigateRelayPage).toHaveBeenCalledWith(deps.source.debugPort, 'https://claude.ai/')
  })

  test('opens the registered Arena Direct Chat page and prepares its adapter', async () => {
    const deps = createController('arena')

    const result = await deps.controller.openMasterSessionSource(deps.source.id)

    expect(deps.ensureSuperAssistantExtension).toHaveBeenCalledWith(
      deps.source.debugPort,
      'arena',
      true,
    )
    expect(deps.sequence).toEqual(['load-extension', 'navigate', 'prepare-sa', 'status'])
    expect(deps.navigateRelayPage).toHaveBeenCalledWith(
      deps.source.debugPort,
      'https://arena.ai/text/direct?model_a=max',
    )
    expect(deps.prepareSuperAssistant).toHaveBeenCalledWith(
      deps.source.debugPort,
      'arena',
      'test-sa-extension',
    )
    expect(result).toMatchObject({ authenticated: false, canConverse: true })
  })

  test('opens Use AI and prepares its adapter without claiming authentication', async () => {
    const deps = createController('useai')

    const result = await deps.controller.openMasterSessionSource(deps.source.id)

    expect(deps.navigateRelayPage).toHaveBeenCalledWith(deps.source.debugPort, 'https://use.ai/es')
    expect(deps.ensureSuperAssistantExtension).toHaveBeenCalledWith(
      deps.source.debugPort,
      'useai',
      true,
    )
    expect(deps.prepareSuperAssistant).toHaveBeenCalledWith(
      deps.source.debugPort,
      'useai',
      'test-sa-extension',
    )
    expect(deps.sequence).toEqual(['load-extension', 'navigate', 'prepare-sa', 'status'])
    expect(result).toMatchObject({ authenticated: false, canConverse: true, superAssistantReady: true })
  })

  test('hands the source\'s pinned SuperAssistant version to the extension step', async () => {
    const deps = createController('arena', 'stable-1')

    await deps.controller.openMasterSessionSource(deps.source.id)

    expect(deps.ensureSuperAssistantExtension).toHaveBeenCalledWith(
      deps.source.debugPort,
      'arena',
      true,
      { extensionVersion: 'stable-1' },
    )
    expect(deps.sequence).toEqual(['load-extension', 'navigate', 'prepare-sa', 'status'])
  })

  test('keeps the pinned version when the previous platform tab is restored', async () => {
    const deps = createController('arena', 'stable-1')
    deps.hasRestorablePlatformPage.mockResolvedValue(true)

    await deps.controller.openMasterSessionSource(deps.source.id, { resumePreviousConversation: true })

    expect(deps.ensureSuperAssistantExtension).toHaveBeenCalledWith(
      deps.source.debugPort,
      'arena',
      false,
      { extensionVersion: 'stable-1' },
    )
  })

  test('an unpinned source keeps the historical three-argument call', async () => {
    const deps = createController('arena')

    await deps.controller.openMasterSessionSource(deps.source.id)

    expect(deps.ensureSuperAssistantExtension.mock.calls[0]).toHaveLength(3)
  })

  test('stops before navigating or preparing anything when the pinned version cannot run', async () => {
    const deps = createController('arena', 'stable-1')
    deps.ensureSuperAssistantExtension.mockRejectedValue(new Error('ya ejecuta otra build de SuperAssistant'))

    await expect(deps.controller.openMasterSessionSource(deps.source.id))
      .rejects.toThrow('ya ejecuta otra build de SuperAssistant')

    expect(deps.navigateRelayPage).not.toHaveBeenCalled()
    expect(deps.prepareSuperAssistant).not.toHaveBeenCalled()
    expect(deps.getMasterSessionStatus).not.toHaveBeenCalled()
  })

  test('does not touch the extension step when SuperAssistant preparation is skipped, even if pinned', async () => {
    const deps = createController('arena', 'stable-1')

    await deps.controller.openMasterSessionSource(deps.source.id, { prepareSuperAssistant: false })

    expect(deps.ensureSuperAssistantExtension).not.toHaveBeenCalled()
  })
})
