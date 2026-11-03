import { ensureWebUIStarted, stopWebUI } from '../../services/webUI/index.js'
import { getWebUIPort } from '../../services/webUI/WebUIServer.js'
import { applicationMCPBridge } from '../../services/mcpServer/ApplicationMCPBridge.js'

export const CLOUD_WORKSPACE_URL = process.env.OPENMCP_CLOUD_WORKSPACE_URL || 'https://openmcpweblock-workspace.vercel.app'

export async function workspaceCmd(args: string): Promise<string> {
  if (args.includes('stop')) {
    stopWebUI()
    return 'WebUI de Workspace detenida · el estado del puente MCP no se modificó'
  }
  if (args.includes('status')) {
    const bridge = applicationMCPBridge.status()
    return `WebUI: http://localhost:${getWebUIPort()} · Cloud: ${CLOUD_WORKSPACE_URL} · Puente MCP: ${bridge.state}`
  }
  if (args.includes('cloud')) {
    return `Cloud Workspace (público para cualquier internauta): ${CLOUD_WORKSPACE_URL}`
  }

  ensureWebUIStarted()
  return `Workspace iniciado: http://localhost:${getWebUIPort()} · Cloud público: ${CLOUD_WORKSPACE_URL} · la interfaz no inicia el puente MCP; se activa al crear una invitación`
}
