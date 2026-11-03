import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import {
  getBrowserProfileMasterUserDataDirectory,
  listChromeProfileProcessIdsUsingUserDataDirectory,
} from './ChromeProfileRegistry.js'
import { findChromePath, isPortActive } from './SessionBroker.js'

export const BROWSER_PROFILE_MASTER_DEBUG_PORT = 9510
const PROFILE_MASTER_URL = 'https://accounts.google.com/'

async function isProfileMasterReady(): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${BROWSER_PROFILE_MASTER_DEBUG_PORT}/json/version`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!response.ok) return false
    const version = await response.json() as { webSocketDebuggerUrl?: unknown }
    return typeof version.webSocketDebuggerUrl === 'string'
  } catch {
    return false
  }
}

export async function openBrowserProfileMaster(): Promise<{
  debugPort: number
  profileDirectory: string
  alreadyOpen: boolean
}> {
  const profileDirectory = getBrowserProfileMasterUserDataDirectory()
  const profileProcesses = await listChromeProfileProcessIdsUsingUserDataDirectory(profileDirectory)
  const portActive = await isPortActive(BROWSER_PROFILE_MASTER_DEBUG_PORT)
  if (portActive) {
    if (profileProcesses.length > 0 && await isProfileMasterReady()) {
      return { debugPort: BROWSER_PROFILE_MASTER_DEBUG_PORT, profileDirectory, alreadyOpen: true }
    }
    throw new Error(
      `El puerto ${BROWSER_PROFILE_MASTER_DEBUG_PORT} ya está ocupado por otro proceso; ` +
      'no se abrirá el Perfil Maestro para evitar conectar con una instancia equivocada.',
    )
  }
  if (profileProcesses.length > 0) {
    throw new Error(
      'El Perfil Maestro ya tiene un proceso Chrome abierto sin su puerto de depuración disponible. ' +
      'Guarda el trabajo y cierra esa ventana normalmente antes de volver a abrirlo.',
    )
  }

  fs.mkdirSync(path.join(profileDirectory, 'Default'), { recursive: true })
  const chrome = spawn(findChromePath(), [
    `--remote-debugging-port=${BROWSER_PROFILE_MASTER_DEBUG_PORT}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDirectory}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
    '--new-window',
    PROFILE_MASTER_URL,
  ], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  const spawnError = new Promise<never>((_, reject) => {
    chrome.once('error', reject)
  })
  chrome.unref()

  const deadline = Date.now() + 20000
  const waitUntilReady = async (): Promise<void> => {
    while (Date.now() < deadline) {
      if (await isProfileMasterReady()) return
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new Error(
      `El Perfil Maestro no respondió por CDP en el puerto ${BROWSER_PROFILE_MASTER_DEBUG_PORT} en 20 segundos.`,
    )
  }
  try {
    await Promise.race([waitUntilReady(), spawnError])
  } catch (error) {
    throw new Error(`No se pudo abrir el Perfil Maestro de navegador: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { debugPort: BROWSER_PROFILE_MASTER_DEBUG_PORT, profileDirectory, alreadyOpen: false }
}
