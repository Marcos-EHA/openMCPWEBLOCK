import type { WorkspaceChatDelivery, WorkspaceChatResponseState } from './WorkspaceInstanceChatStore.js'

/** Marker appended by the Antigravity adapter when it cuts a long reply. */
export const TRUNCATION_MARKER = '[Respuesta truncada en Workspace;'

export interface SendOutcomeInput {
  /**
   * 'direct': the adapter itself returns the assistant reply.
   * 'task-handoff': the prompt was only queued as a task for another app,
   * so any text returned by the bridge was written by Workspace, not by the assistant.
   */
  channel: 'direct' | 'task-handoff'
  delivery?: 'submitted' | 'unknown'
  responseStatus?: 'received' | 'pending'
  response?: string
}

export interface OutcomeRecord {
  role: 'assistant' | 'status'
  text: string
  delivery: WorkspaceChatDelivery
  responseState: WorkspaceChatResponseState
  diagnostic?: string
}

export interface FailureRecord {
  role: 'error'
  text: string
  delivery: WorkspaceChatDelivery
  responseState: WorkspaceChatResponseState
}

/**
 * Errors thrown by our own adapters before anything left the composer. They are
 * the only failures that prove the prompt was not sent.
 */
const NOT_SENT_PATTERN = /no send action was taken|no prompt was entered or sent/i

/**
 * Turns the result of a send into one structured record. An assistant record is
 * produced only when real, non-empty text was captured after a verified delivery.
 */
export function classifySendOutcome(input: SendOutcomeInput): OutcomeRecord {
  if (input.channel === 'task-handoff') {
    return {
      role: 'status',
      text: 'Tarea registrada; la aplicación todavía no la ha reclamado. No hay respuesta del asistente.',
      delivery: 'unknown',
      responseState: 'pending',
      diagnostic: 'queued-as-workspace-task',
    }
  }

  const delivery = input.delivery ?? 'submitted'
  const response = input.response
  const hasText = typeof response === 'string' && response.trim().length > 0
  const status = input.responseStatus ?? (hasText ? 'received' : 'pending')

  if (delivery === 'unknown') {
    return {
      role: 'status',
      text: 'No se pudo confirmar la entrega. Revisa la instancia antes de volver a enviar.',
      delivery: 'unknown',
      responseState: 'indeterminate',
      diagnostic: 'delivery-unconfirmed',
    }
  }
  if (status === 'pending') {
    return {
      role: 'status',
      text: 'Mensaje enviado; la respuesta todavía está pendiente.',
      delivery: 'submitted',
      responseState: 'pending',
      diagnostic: 'response-not-confirmed',
    }
  }
  if (!hasText) {
    return {
      role: 'status',
      text: 'Mensaje enviado, pero la instancia no devolvió texto de respuesta verificable.',
      delivery: 'submitted',
      responseState: 'indeterminate',
      diagnostic: 'empty-response',
    }
  }
  const truncated = response!.includes(TRUNCATION_MARKER)
  return {
    role: 'assistant',
    text: response!,
    delivery: 'submitted',
    responseState: truncated ? 'truncated' : 'complete',
  }
}

/**
 * Classifies a thrown error. 'not-sent' is recorded only when the caller says so
 * explicitly or the error comes from a pre-send check; anything else, including
 * a timeout, stays indeterminate so the prompt is not resent automatically.
 */
export function classifyFailure(message: string, options: { notSent?: boolean } = {}): FailureRecord {
  const notSent = options.notSent === true || NOT_SENT_PATTERN.test(message)
  return {
    role: 'error',
    text: message,
    delivery: notSent ? 'not-sent' : 'unknown',
    responseState: notSent ? 'failed' : 'indeterminate',
  }
}
