/**
 * LocalInteractionBridge — Dispatches prompts from the Workspace WebUI
 * to local AI instances and returns their responses.
 *
 * This bridge enables the WebUI to act as the central control point:
 * the user sends a prompt from the Workspace input bar, the bridge
 * delivers it to the target local instance, and the response flows
 * back into the Workspace chat via WorkspaceParticipants.
 *
 * Interaction methods per platform:
 * - claude-code:     CLI pipe (`claude -p "..." --output-format text`)
 * - claude-desktop:  MCP-based task polling (already registered as MCP client)
 * - vscode:          Workspace MCP task handoff (not direct chat control)
 * - antigravity:     direct CDP interaction with an explicitly selected chat
 *
 * Design: each dispatch is async and resolves with the response text.
 * The caller (integration.ts) handles auto-claiming and completing
 * the WorkspaceParticipant task lifecycle.
 */

import { execFile } from 'child_process'
import { getLocalInstanceManager, type LocalInstance } from './LocalInstanceManager.js'
import { getLocalPlatformById } from '../../utils/localPlatforms.js'
import type { WorkspaceParticipants } from '../collaboration/WorkspaceParticipants.js'

export interface LocalPromptResult {
  ok: boolean
  response?: string
  error?: string
  delivery?: 'submitted' | 'unknown'
  model?: string
  conversationId?: string
  responseStatus?: 'received' | 'pending'
  verificationError?: string
  taskId?: string
  /** Milliseconds the interaction took */
  durationMs: number
}

/**
 * Send a prompt to a local instance and wait for the response.
 *
 * The method chosen depends on the platform: Claude Code uses its CLI,
 * Antigravity uses the selected local chat through CDP, and other local apps
 * retain their existing bridge behavior.
 */
export async function sendLocalPrompt(
  instanceId: string,
  prompt: string,
  conversationId?: string,
  expectedModel?: string,
): Promise<LocalPromptResult> {
  const manager = getLocalInstanceManager()
  const instance = manager.getInstance(instanceId)
  if (!instance) {
    return { ok: false, error: `Instancia local "${instanceId}" no encontrada.`, durationMs: 0 }
  }
  if (instance.status !== 'ready') {
    return { ok: false, error: `Instancia "${instanceId}" no está lista (estado: ${instance.status}).`, durationMs: 0 }
  }

  const platform = getLocalPlatformById(instance.platformId)
  if (!platform) {
    return { ok: false, error: `Plataforma "${instance.platformId}" no reconocida.`, durationMs: 0 }
  }

  const start = Date.now()

  switch (platform.id) {
    case 'claude-code':
      return sendViaClaudeCodeCLI(instance, prompt, start)

    case 'claude-desktop':
      return {
        ok: false,
        error: 'Claude Desktop no acepta envíos directos desde este puente. Encola la tarea para un participante MCP conectado desde Workspace.',
        durationMs: Date.now() - start,
      }

    case 'vscode':
      return {
        ok: false,
        error: 'VS Code no acepta envíos directos desde este puente. Encola la tarea para un participante MCP conectado desde Workspace.',
        durationMs: Date.now() - start,
      }

    case 'antigravity':
      if (!conversationId) {
        return {
          ok: false,
          error: 'Selecciona primero una conversación de Antigravity (o “Nuevo chat”) en el panel de historial.',
          durationMs: Date.now() - start,
        }
      }
      if (!expectedModel?.trim()) {
        return {
          ok: false,
          error: 'Abre la conversación desde el historial para verificar el modelo antes de enviar.',
          durationMs: Date.now() - start,
        }
      }
      try {
        const { sendAntigravityPrompt } = await import('./AntigravityController.js')
        const sent = await sendAntigravityPrompt(instance, conversationId, prompt, expectedModel)
        return {
          ok: true,
          ...(sent.response ? { response: sent.response } : {}),
          delivery: sent.delivery,
          model: sent.model,
          conversationId: sent.conversationId,
          responseStatus: sent.responseStatus,
          ...(sent.verificationError ? { verificationError: sent.verificationError } : {}),
          durationMs: Date.now() - start,
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          durationMs: Date.now() - start,
        }
      }

    default:
      return { ok: false, error: `Plataforma "${platform.id}" no tiene método de interacción implementado.`, durationMs: Date.now() - start }
  }
}

/**
 * Execute a prompt via Claude Code CLI.
 * Uses `claude -p "prompt" --output-format text` for direct interaction.
 */
async function sendViaClaudeCodeCLI(
  instance: LocalInstance,
  prompt: string,
  startTime: number,
): Promise<LocalPromptResult> {
  return new Promise(resolve => {
    const executablePath = instance.executablePath || 'claude'
    const args = ['-p', prompt, '--output-format', 'text']

    // Add working directory if available
    if (instance.workingDirectory) {
      args.push('--cwd', instance.workingDirectory)
    }

    const child = execFile(executablePath, args, {
      encoding: 'utf-8',
      maxBuffer: 1024 * 1024, // 1MB max response
      timeout: 5 * 60 * 1000, // 5 minute timeout
      cwd: instance.workingDirectory || undefined,
    }, (error, stdout, stderr) => {
      const durationMs = Date.now() - startTime
      if (error) {
        resolve({
          ok: false,
          error: `Claude Code error: ${error.message}${stderr ? `\n${stderr}` : ''}`,
          durationMs,
        })
        return
      }
      resolve({
        ok: true,
        response: stdout.trim() || '(respuesta vacía)',
        durationMs,
      })
    })
  })
}

/** Queue work only for a live MCP participant; local process detection is not a connection. */
export function queueLocalWorkspacePrompt(
  participants: WorkspaceParticipants,
  platformId: 'vscode' | 'claude-desktop',
  prompt: string,
): LocalPromptResult {
  const startedAt = Date.now()
  const matches = participants.listParticipants().filter(participant => {
    if (participant.status === 'offline' || participant.id.startsWith('local-')) return false
    const identity = `${participant.id} ${participant.provider} ${participant.displayName}`.toLowerCase()
    return platformId === 'vscode'
      ? /vscode|vs code|visual studio code/.test(identity)
      : /claude[- ]desktop/.test(identity)
  })
  if (matches.length === 0) {
    return {
      ok: false,
      error: `No hay un participante MCP ${platformId === 'vscode' ? 'de VS Code' : 'de Claude Desktop'} conectado. ` +
        'Conecta la extensión/cliente al servidor MCP del Workspace y regístralo con workspace_join; detectar el proceso de la aplicación no crea esa conexión.',
      durationMs: Date.now() - startedAt,
    }
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: `Hay ${matches.length} participantes MCP compatibles. Elige uno en Destino IDE para evitar enviar la tarea a la instancia equivocada.`,
      durationMs: Date.now() - startedAt,
    }
  }
  try {
    const task = participants.assignTask(matches[0].id, prompt)
    return {
      ok: true,
      delivery: 'submitted',
      responseStatus: 'pending',
      taskId: task.id,
      verificationError: `Tarea encolada para ${matches[0].displayName}; espera a que la reclame y complete vía MCP.`,
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
    }
  }
}

/**
 * Check if a local instance supports direct (synchronous) prompt execution.
 * Returns true if sendLocalPrompt will actually execute the prompt and wait
 * for a response, false if it will only assign a pending task.
 */
export function supportsDirectExecution(platformId: string): boolean {
  return platformId === 'claude-code'
}

/**
 * Get a human-readable description of the interaction method for a platform.
 */
export function getInteractionMethod(platformId: string): string {
  switch (platformId) {
    case 'claude-code':
      return 'Ejecución directa vía CLI'
    case 'claude-desktop':
      return 'Tarea vía MCP (Claude Desktop reclama)'
    case 'vscode':
      return 'Tarea vía MCP (extensión IDE reclama)'
    case 'antigravity':
      return 'Control directo de Antigravity (chat local)'
    default:
      return 'No disponible'
  }
}
