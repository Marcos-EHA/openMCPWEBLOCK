import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateApiOrchestratorResponse } from './ApiOrchestratorBrain.js'
import {
  API_ORCHESTRATOR_MODELS,
  DEFAULT_API_ORCHESTRATOR_MODEL,
  isApiOrchestratorModel,
} from './apiOrchestratorModels.js'

let projectDir: string
let originalFetch: typeof fetch
let originalGeminiKey: string | undefined
let originalSentinelKey: string | undefined
let originalGeminiModel: string | undefined

beforeEach(async () => {
  originalFetch = globalThis.fetch
  originalGeminiKey = process.env.GEMINI_API_KEY
  originalSentinelKey = process.env.CENTINELA_API_KEY
  originalGeminiModel = process.env.GEMINI_MODEL
  delete process.env.GEMINI_API_KEY
  delete process.env.CENTINELA_API_KEY
  delete process.env.GEMINI_MODEL
  projectDir = await mkdtemp(join(tmpdir(), 'api-orchestrator-'))
  await writeFile(join(projectDir, '.env'), 'GEMINI_API_KEY=api-test-key\n')
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY
  else process.env.GEMINI_API_KEY = originalGeminiKey
  if (originalSentinelKey === undefined) delete process.env.CENTINELA_API_KEY
  else process.env.CENTINELA_API_KEY = originalSentinelKey
  if (originalGeminiModel === undefined) delete process.env.GEMINI_MODEL
  else process.env.GEMINI_MODEL = originalGeminiModel
  await rm(projectDir, { recursive: true, force: true })
})

describe('API orchestrator Gemini model selection', () => {
  test('uses the selected model and its project Gemini key', async () => {
    let requestedUrl: URL | undefined
    let requestBody: Record<string, any> | undefined
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requestedUrl = new URL(String(input))
      requestBody = JSON.parse(String(init?.body))
      return Response.json({
        candidates: [{ content: { parts: [{ text: 'Plan recibido.' }] } }],
      })
    }) as typeof fetch

    const result = await generateApiOrchestratorResponse(
      'Organiza esta tarea.',
      'gemini-2.5-flash-lite',
      projectDir,
    )

    expect(result).toBe('Plan recibido.')
    expect(requestedUrl?.pathname).toBe(
      '/v1beta/models/gemini-2.5-flash-lite:generateContent',
    )
    expect(requestedUrl?.searchParams.get('key')).toBe('api-test-key')
    expect(requestBody?.systemInstruction).toBeDefined()
  })

  test('does not silently replace a selected model when Google rejects it', async () => {
    const requestedModels: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      requestedModels.push(url.pathname.split('/models/')[1]?.split(':')[0] ?? '')
      return Response.json(
        { error: { message: 'The selected model is not available to this project.' } },
        { status: 404 },
      )
    }) as typeof fetch

    await expect(generateApiOrchestratorResponse(
      'Organiza esta tarea.',
      DEFAULT_API_ORCHESTRATOR_MODEL,
      projectDir,
    )).rejects.toThrow('The selected model is not available to this project.')
    expect(requestedModels).toEqual([DEFAULT_API_ORCHESTRATOR_MODEL])
  })

  test('prepares a worker launch proposal without launching instances', async () => {
    const requestBodies: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      requestBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      if (requestBodies.length === 1) {
        return Response.json({
          candidates: [{
            content: {
              parts: [{
                functionCall: {
                  name: 'propose_worker_launch',
                  args: { count: 2 },
                },
              }],
            },
          }],
        })
      }
      return Response.json({
        candidates: [{ content: { parts: [{ text: 'Preparé una propuesta; espera tu confirmación.' }] } }],
      })
    }) as typeof fetch

    const proposals: Array<{ platformId: string; count: number }> = []
    const result = await generateApiOrchestratorResponse(
      'Necesito dos workers nuevos.',
      DEFAULT_API_ORCHESTRATOR_MODEL,
      projectDir,
      { platformId: 'chatgpt', onLaunchProposal: proposal => proposals.push(proposal) },
    )

    expect(result).toBe('Preparé una propuesta; espera tu confirmación.')
    expect(proposals).toEqual([{ platformId: 'chatgpt', count: 2 }])
    expect(requestBodies[0]?.tools).toBeDefined()
    expect(JSON.stringify(requestBodies[1]?.contents)).toContain('Nada se ha iniciado')
  })

  test('rejects an out-of-range worker count without creating a proposal', async () => {
    globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) => Response.json({
      candidates: [{
        content: {
          parts: [{
            functionCall: {
              name: 'propose_worker_launch',
              args: { count: 21 },
            },
          }],
        },
      }],
    })) as typeof fetch
    const proposals: Array<{ platformId: string; count: number }> = []

    await expect(generateApiOrchestratorResponse(
      'Necesito demasiados workers.',
      DEFAULT_API_ORCHESTRATOR_MODEL,
      projectDir,
      { platformId: 'chatgpt', onLaunchProposal: proposal => proposals.push(proposal) },
    )).rejects.toThrow('entero entre 1 y 20')
    expect(proposals).toEqual([])
  })

  test('offers only the supported model ids and defaults to Gemini 3.8 Flash', () => {
    expect(DEFAULT_API_ORCHESTRATOR_MODEL).toBe('gemini-3.8-flash')
    expect(API_ORCHESTRATOR_MODELS.map(model => model.id)).toEqual([
      'gemini-3.8-flash',
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
    ])
    expect(isApiOrchestratorModel('gemini-2.5-flash')).toBe(true)
    expect(isApiOrchestratorModel('some-other-model')).toBe(false)
  })
})
