export const API_ORCHESTRATOR_MODELS = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite' },
] as const

export type ApiOrchestratorModel = typeof API_ORCHESTRATOR_MODELS[number]['id']

export const DEFAULT_API_ORCHESTRATOR_MODEL: ApiOrchestratorModel = 'gemini-3.8-flash'

export function isApiOrchestratorModel(value: unknown): value is ApiOrchestratorModel {
  return typeof value === 'string' &&
    API_ORCHESTRATOR_MODELS.some(model => model.id === value)
}

export function resolveApiOrchestratorModel(value: unknown): ApiOrchestratorModel {
  if (value === undefined) return DEFAULT_API_ORCHESTRATOR_MODEL
  if (isApiOrchestratorModel(value)) return value
  throw new Error(`El modelo Gemini configurado para el orquestador no es compatible: ${String(value)}.`)
}
