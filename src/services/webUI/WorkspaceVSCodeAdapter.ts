import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strFromU8, unzipSync } from 'fflate'
import { execFileNoThrowWithCwd } from '../../utils/execFileNoThrow.js'
import { getVSCodeIDECommand } from '../../utils/ide.js'
import { getLocalInstanceManager, type LocalInstanceManager } from '../localInstances/LocalInstanceManager.js'

const WORKSPACE_JOIN_EXTENSION_ID = 'openmcp.openmcp-workspace-join'
const EXTENSION_VSIX_NAME = 'openmcp-workspace-join.vsix'

export type WorkspaceVSCodeAdaptationMode = 'temporary' | 'permanent'

let selectedAdaptationMode: WorkspaceVSCodeAdaptationMode | undefined

export function getWorkspaceVSCodeAdaptationMode(): {
  mode: WorkspaceVSCodeAdaptationMode | null
} {
  return { mode: selectedAdaptationMode ?? null }
}

type AdapterDependencies = {
  manager?: Pick<LocalInstanceManager, 'discoverRunningInstances' | 'getInstance'>
  getCommand?: typeof getVSCodeIDECommand
  exec?: typeof execFileNoThrowWithCwd
  findVsix?: () => string
  getExtensionVersion?: (vsixPath: string) => string
}

function getPackagedExtensionVersion(vsixPath: string): string {
  const contents = unzipSync(readFileSync(vsixPath))
  const manifest = contents['extension/package.json']
  if (!manifest) throw new Error('El paquete de la extensión no contiene su manifiesto.')
  const packageJson = JSON.parse(strFromU8(manifest)) as { version?: unknown }
  if (typeof packageJson.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(packageJson.version)) {
    throw new Error('El paquete de la extensión contiene una versión inválida.')
  }
  return packageJson.version
}

function getInstalledExtensionVersion(output: string): string | null {
  for (const entry of output.split(/\r?\n/u)) {
    const match = entry.trim().match(/^([^@]+)@(.+)$/u)
    if (match?.[1]?.toLowerCase() === WORKSPACE_JOIN_EXTENSION_ID && match[2]) return match[2]
  }
  return null
}

function findWorkspaceJoinVsix(): string {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(moduleDirectory, EXTENSION_VSIX_NAME),
    resolve(moduleDirectory, '../../../dist', EXTENSION_VSIX_NAME),
    resolve(process.cwd(), 'dist', EXTENSION_VSIX_NAME),
  ]
  const vsixPath = candidates.find(candidate => existsSync(candidate))
  if (!vsixPath) {
    throw new Error('No se encontró el paquete de la extensión. Vuelve a compilar OpenMCP y reintenta.')
  }
  return vsixPath
}

export async function adaptDetectedVSCodeInstance(
  instanceId: string,
  mode: WorkspaceVSCodeAdaptationMode = 'permanent',
  dependencies: AdapterDependencies = {},
): Promise<{
  instanceId: string
  extensionId: string
  alreadyInstalled: boolean
  installedVersion: string | null
  targetVersion: string
  verifiedInstalledVersion: string
  activationWindowRequested: true
  mode: WorkspaceVSCodeAdaptationMode
}> {
  if (mode !== 'temporary' && mode !== 'permanent') {
    throw new Error('Elige una duración de adaptación válida para VS Code.')
  }
  const manager = dependencies.manager ?? getLocalInstanceManager()
  await manager.discoverRunningInstances()
  const instance = manager.getInstance(instanceId)
  if (!instance || instance.status !== 'ready' || instance.platformId !== 'vscode') {
    throw new Error('La instancia VS Code ya no está disponible. Actualiza la lista y vuelve a intentarlo.')
  }

  const getCommand = dependencies.getCommand ?? getVSCodeIDECommand
  const exec = dependencies.exec ?? execFileNoThrowWithCwd
  const command = await getCommand('vscode')
  if (!command) {
    throw new Error('No se encontró el comando CLI de VS Code para instalar la extensión.')
  }
  const list = await exec(command, ['--list-extensions', '--show-versions'], {
    timeout: 20_000,
    preserveOutputOnError: true,
  })
  if (list.code !== 0) {
    throw new Error(`No se pudieron consultar las extensiones de VS Code: ${list.error || list.stderr}`)
  }
  const installedVersion = getInstalledExtensionVersion(list.stdout)
  const alreadyInstalled = list.stdout.split(/\r?\n/u)
    .some(extension => extension.trim().toLowerCase() === WORKSPACE_JOIN_EXTENSION_ID ||
      extension.trim().toLowerCase().startsWith(`${WORKSPACE_JOIN_EXTENSION_ID}@`))
  const findVsix = dependencies.findVsix ?? findWorkspaceJoinVsix
  const vsixPath = findVsix()
  const getExtensionVersion = dependencies.getExtensionVersion ?? getPackagedExtensionVersion
  const targetVersion = getExtensionVersion(vsixPath)
  const install = await exec(
    command,
    ['--force', '--install-extension', vsixPath],
    { timeout: 60_000, preserveOutputOnError: true },
  )
  if (install.code !== 0) {
    throw new Error(`VS Code no pudo instalar o actualizar OpenMCP Workspace Join: ${install.error || install.stderr}`)
  }

  const verification = await exec(command, ['--list-extensions', '--show-versions'], {
    timeout: 20_000,
    preserveOutputOnError: true,
  })
  if (verification.code !== 0) {
    throw new Error(
      `La extensión se instaló, pero no se pudo verificar la versión en el perfil de VS Code seleccionado: ` +
      `${verification.error || verification.stderr}`,
    )
  }
  const verifiedInstalledVersion = getInstalledExtensionVersion(verification.stdout)
  if (verifiedInstalledVersion !== targetVersion) {
    throw new Error(
      `El perfil de VS Code seleccionado no confirmó OpenMCP Workspace Join ${targetVersion}; ` +
      `versión detectada: ${verifiedInstalledVersion ?? 'no instalada'}. ` +
      `No se abrió una ventana nueva para evitar afirmar una actualización incompleta.`,
    )
  }

  const activationWindow = await exec(command, ['--new-window'], {
    timeout: 30_000,
    preserveOutputOnError: true,
  })
  if (activationWindow.code !== 0) {
    throw new Error(
      `La extensión se instaló, pero VS Code no pudo abrir una ventana nueva para activarla: ` +
      `${activationWindow.error || activationWindow.stderr}`,
    )
  }
  selectedAdaptationMode = mode

  return {
    instanceId,
    extensionId: WORKSPACE_JOIN_EXTENSION_ID,
    alreadyInstalled,
    installedVersion,
    targetVersion,
    verifiedInstalledVersion,
    activationWindowRequested: true,
    mode,
  }
}
