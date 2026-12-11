/**
 * Type declarations for `types/message.js`, which the upstream mirror stripped.
 *
 * This is a .d.ts on purpose: tsc resolves it, while scripts/build.ts only looks
 * for .js/.ts/.tsx siblings, so the bundler keeps stubbing this module exactly as
 * before and runtime behavior is unchanged.
 *
 * Precise: UserMessage, AssistantMessage, ProgressMessage and the
 * informational / permission_retry / bridge_status system subtypes (derived from
 * their constructors in utils/messages.ts).
 * Loose (extra fields allowed): variants whose construction was not verified.
 */
import type { UUID } from 'crypto'
import type { BetaMessage, BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import type { Progress } from '../Tool.js'

export type MessageOrigin = Record<string, any>
export type PartialCompactDirection = 'from' | 'up_to'
export type SystemMessageLevel = 'info' | 'warning' | 'error'

export interface UserMessage {
  type: 'user'
  message: { role: 'user'; content: string | ContentBlockParam[] }
  uuid: UUID | string
  timestamp: string
  isMeta?: true
  isVisibleInTranscriptOnly?: true
  isVirtual?: true
  isCompactSummary?: true
  summarizeMetadata?: {
    messagesSummarized: number
    userContext?: string
    direction?: PartialCompactDirection
  }
  toolUseResult?: unknown
  mcpMeta?: {
    _meta?: Record<string, unknown>
    structuredContent?: Record<string, unknown>
  }
  imagePasteIds?: number[]
  sourceToolAssistantUUID?: UUID
  permissionMode?: string
  origin?: MessageOrigin
}

export interface AssistantMessage {
  type: 'assistant'
  uuid: UUID | string
  timestamp: string
  message: BetaMessage
  requestId?: string
  apiError?: any
  error?: any
  errorDetails?: string
  isApiErrorMessage?: boolean
  isVirtual?: true
  [key: string]: any
}

export interface ProgressMessage<P extends Progress = Progress> {
  type: 'progress'
  data: P
  toolUseID: string
  parentToolUseID: string
  uuid: UUID | string
  timestamp: string
}

export interface AttachmentMessage {
  type: 'attachment'
  attachment: { type: string; [key: string]: any }
  uuid: UUID | string
  timestamp: string
  [key: string]: any
}

interface SystemMessageBase {
  type: 'system'
  subtype: string
  uuid: UUID | string
  timestamp: string
  isMeta?: boolean
  content?: string
  level?: SystemMessageLevel | string
  [key: string]: any
}

export interface SystemInformationalMessage extends SystemMessageBase {
  subtype: 'informational'
  content: string
  level: SystemMessageLevel
  toolUseID?: string
  preventContinuation?: boolean
}

export interface SystemPermissionRetryMessage extends SystemMessageBase {
  subtype: 'permission_retry'
  content: string
  commands: string[]
}

export interface SystemBridgeStatusMessage extends SystemMessageBase {
  subtype: 'bridge_status'
  content: string
  url: string
  upgradeNudge?: string
}

export interface SystemCompactBoundaryMessage extends SystemMessageBase { subtype: 'compact_boundary' }
export interface SystemMicrocompactBoundaryMessage extends SystemMessageBase { subtype: 'microcompact_boundary' }
export interface SystemStopHookSummaryMessage extends SystemMessageBase { subtype: 'stop_hook_summary' }
export interface SystemMemorySavedMessage extends SystemMessageBase { subtype: 'memory_saved' }
export interface SystemLocalCommandMessage extends SystemMessageBase { subtype: 'local_command' }
export interface SystemTurnDurationMessage extends SystemMessageBase { subtype: 'turn_duration' }
export interface SystemApiMetricsMessage extends SystemMessageBase { subtype: 'api_metrics' }
export interface SystemAgentsKilledMessage extends SystemMessageBase { subtype: 'agents_killed' }
export interface SystemScheduledTaskFireMessage extends SystemMessageBase { subtype: 'scheduled_task_fire' }
export interface SystemFileSnapshotMessage extends SystemMessageBase { subtype: 'file_snapshot' }
export interface SystemAwaySummaryMessage extends SystemMessageBase { subtype: 'away_summary' }
export interface SystemAPIErrorMessage extends SystemMessageBase { subtype: 'api_error' }
export interface SystemThinkingMessage extends SystemMessageBase { subtype: 'thinking' }

export type SystemMessage =
  | SystemInformationalMessage
  | SystemPermissionRetryMessage
  | SystemBridgeStatusMessage
  | SystemCompactBoundaryMessage
  | SystemMicrocompactBoundaryMessage
  | SystemStopHookSummaryMessage
  | SystemMemorySavedMessage
  | SystemLocalCommandMessage
  | SystemTurnDurationMessage
  | SystemApiMetricsMessage
  | SystemAgentsKilledMessage
  | SystemScheduledTaskFireMessage
  | SystemFileSnapshotMessage
  | SystemAwaySummaryMessage
  | SystemAPIErrorMessage
  | SystemThinkingMessage

export interface TombstoneMessage { type: 'tombstone'; message: Message; [key: string]: any }
export interface ToolUseSummaryMessage { type: 'tool_use_summary'; uuid: UUID | string; [key: string]: any }
export type HookResultMessage = AttachmentMessage | ProgressMessage<import('./hooks.js').HookProgress>

export type Message =
  | UserMessage
  | AssistantMessage
  | ProgressMessage
  | SystemMessage
  | AttachmentMessage

export type NormalizedUserMessage = Omit<UserMessage, 'message'> & {
  message: { role: 'user'; content: ContentBlockParam[] }
}
export type NormalizedAssistantMessage = AssistantMessage
export type NormalizedMessage =
  | NormalizedUserMessage
  | NormalizedAssistantMessage
  | ProgressMessage
  | SystemMessage
  | AttachmentMessage

export interface GroupedToolUseMessage { type: 'grouped_tool_use'; uuid: UUID | string; [key: string]: any }
export interface CollapsedReadSearchGroup { type: 'collapsed_read_search'; uuid: UUID | string; [key: string]: any }
export type CollapsibleMessage = NormalizedAssistantMessage | NormalizedUserMessage | GroupedToolUseMessage
export type RenderableMessage = NormalizedMessage | GroupedToolUseMessage | CollapsedReadSearchGroup

export interface StreamEvent { type: 'stream_event'; event: any; [key: string]: any }
export interface RequestStartEvent { type: 'stream_request_start'; [key: string]: any }
export interface StopHookInfo { command?: string; promptText?: string; durationMs?: number; [key: string]: any }
export interface CompactMetadata { [key: string]: any }

export type { BetaUsage as Usage }
