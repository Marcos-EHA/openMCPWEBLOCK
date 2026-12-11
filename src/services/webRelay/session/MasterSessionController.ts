import { ensureSAExtensionLoaded, navigateRelayPage, reloadRelayPage } from '../ChromeCDP.js'
import { ensureMasterSessionRunning, hasRestorableMasterPage, SessionBroker } from './SessionBroker.js'
import { getMasterSessionSource, type MasterSessionSource } from './MasterSessionRegistry.js'
import { getWebPlatformById } from '../../../utils/webPlatforms.js'

export interface MasterSessionOpenOptions {
  resumePreviousConversation?: boolean
  prepareSuperAssistant?: boolean
}

interface MasterSessionControllerDependencies {
  ensureMasterSessionRunning: (
    sourceId: string,
    options?: { restorePreviousSession?: boolean },
  ) => Promise<number>
  getMasterSessionSource: typeof getMasterSessionSource
  getPlatformUrl: (platformId: string) => string | undefined
  hasRestorablePlatformPage: (
    debugPort: number,
    platformId: MasterSessionSource['platformId'],
  ) => Promise<boolean>
  reloadPlatformPage: (
    debugPort: number,
    platformId: MasterSessionSource['platformId'],
  ) => Promise<void>
  ensureSuperAssistantExtension: (
    debugPort: number,
    platformId: string,
    pageNavigationWillFollow?: boolean,
    options?: { extensionVersion?: string },
  ) => Promise<{ extensionId: string; requiresPageReload: boolean }>
  navigateRelayPage: (debugPort: number, url: string) => Promise<void>
  getMasterSessionStatus: (sourceId: string) => Promise<{
    hasValidSession: boolean
    canConverse?: boolean
  }>
  prepareSuperAssistant: (debugPort: number, platformId: string, extensionId?: string) => Promise<void>
}

type MasterSessionOpenResult = {
  sourceId: string
  sourceName: string
  debugPort: number
  authenticated: boolean
  canConverse: boolean
  superAssistantReady: boolean
}

export function createMasterSessionController(dependencies: MasterSessionControllerDependencies) {
  const openingSources = new Map<string, Promise<MasterSessionOpenResult>>()

  async function launchMasterSessionSource(
    sourceId: string,
    options: MasterSessionOpenOptions,
  ): Promise<MasterSessionOpenResult> {
    const source = dependencies.getMasterSessionSource(sourceId)
    const resumePreviousConversation = options.resumePreviousConversation === true
    const debugPort = await dependencies.ensureMasterSessionRunning(sourceId, {
      restorePreviousSession: resumePreviousConversation,
    })
    const platformUrl = dependencies.getPlatformUrl(source.platformId)
    if (!platformUrl) throw new Error(`Unsupported Master Session platform "${source.platformId}".`)

    const prepareSuperAssistant = options.prepareSuperAssistant !== false
    const hasPlatformPage = await dependencies.hasRestorablePlatformPage(debugPort, source.platformId)
    const hasPreviousPlatformPage = resumePreviousConversation && hasPlatformPage
    // Only a pinned source passes the 4th argument: unpinned sources keep the historical call shape.
    const extension = !prepareSuperAssistant
      ? undefined
      : source.extensionVersion
        ? await dependencies.ensureSuperAssistantExtension(
          debugPort,
          source.platformId,
          !hasPreviousPlatformPage,
          { extensionVersion: source.extensionVersion },
        )
        : await dependencies.ensureSuperAssistantExtension(
          debugPort,
          source.platformId,
          !hasPreviousPlatformPage,
        )
    if (!hasPreviousPlatformPage) {
      await dependencies.navigateRelayPage(debugPort, platformUrl)
    } else if (extension?.requiresPageReload) {
      await dependencies.reloadPlatformPage(debugPort, source.platformId)
    }
    if (prepareSuperAssistant) {
      if (extension?.extensionId) {
        await dependencies.prepareSuperAssistant(debugPort, source.platformId, extension.extensionId)
      } else {
        await dependencies.prepareSuperAssistant(debugPort, source.platformId)
      }
    }

    const status = await dependencies.getMasterSessionStatus(sourceId)
    return {
      sourceId,
      sourceName: source.name,
      debugPort,
      authenticated: status.hasValidSession,
      canConverse: status.canConverse === true,
      superAssistantReady: prepareSuperAssistant,
    }
  }

  return {
    openMasterSessionSource(
      sourceId: string,
      options: MasterSessionOpenOptions = {},
    ): Promise<MasterSessionOpenResult> {
      const openKey = [
        sourceId,
        options.resumePreviousConversation === true ? 'restore' : 'fresh',
        options.prepareSuperAssistant === false ? 'without-sa' : 'with-sa',
      ].join(':')
      const pending = openingSources.get(openKey)
      if (pending) return pending

      const opening = launchMasterSessionSource(sourceId, options).finally(() => {
        if (openingSources.get(openKey) === opening) openingSources.delete(openKey)
      })
      openingSources.set(openKey, opening)
      return opening
    },
  }
}

const masterSessionController = createMasterSessionController({
  ensureMasterSessionRunning,
  getMasterSessionSource,
  getPlatformUrl: platformId => getWebPlatformById(platformId)?.url,
  hasRestorablePlatformPage: hasRestorableMasterPage,
  reloadPlatformPage: (debugPort, platformId) => {
    const platformUrl = getWebPlatformById(platformId)?.url
    if (!platformUrl) throw new Error(`Unsupported Master Session platform "${platformId}".`)
    return reloadRelayPage(debugPort, new URL(platformUrl).hostname)
  },
  ensureSuperAssistantExtension: (debugPort, platformId, pageNavigationWillFollow, options) =>
    ensureSAExtensionLoaded(debugPort, platformId, pageNavigationWillFollow, options),
  navigateRelayPage,
  getMasterSessionStatus: sourceId => SessionBroker.getInstance().getMasterStatus(sourceId),
  prepareSuperAssistant: async (debugPort, platformId, extensionId) => {
    const { prepareSAAgentForWebRelay } = await import('../WebRelayProvider.js')
    await prepareSAAgentForWebRelay(debugPort, extensionId, platformId)
  },
})

export const { openMasterSessionSource } = masterSessionController
