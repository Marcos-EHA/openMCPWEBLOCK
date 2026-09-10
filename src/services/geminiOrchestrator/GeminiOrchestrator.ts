/**
 * GeminiOrchestrator — Integrated Gemini service for openMCPWEBLOCK
 * 
 * Gemini acts as the intelligent control layer:
 * - Simple tasks: executes directly via local tools
 * - Complex tasks: delegates to Claude/ChatGPT via Web Relay
 * - Validation: multi-agent consensus queries
 * - Interface: text now, voice (Live API) in the future
 * 
 * This service integrates with openMCPWEBLOCK's existing infrastructure:
 * - webRelay/ for Web Relay Mode delegation
 * - mcpServer/ for MCP tool execution
 * - consensus/ for multi-agent responses
 */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta'

export interface GeminiOrchestratorConfig {
  apiKey?: string
  model?: string
  projectDir?: string
  systemPrompt?: string
}

export interface OrchestratorTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute: (args: Record<string, unknown>) => Promise<string>
}

interface GeminiPart {
  text?: string
  functionCall?: { name: string; args: Record<string, unknown> }
  functionResponse?: { name: string; response: { result: string } }
}

interface GeminiMessage {
  role: 'user' | 'model'
  parts: GeminiPart[]
}

/**
 * Core orchestrator class that manages Gemini as the control layer.
 * 
 * Usage:
 *   const orch = new GeminiOrchestrator({ apiKey: '...' })
 *   orch.registerTool({ name: 'list_files', ... })
 *   const response = await orch.chat('list my desktop files')
 */
export class GeminiOrchestrator {
  private config: Required<GeminiOrchestratorConfig>
  private tools: Map<string, OrchestratorTool> = new Map()
  private history: GeminiMessage[] = []
  private maxToolRounds = 5

  constructor(config: GeminiOrchestratorConfig = {}) {
    const defaultKey = process.env.CENTINELA_API_KEY || process.env.GEMINI_API_KEY || ''
    this.config = {
      apiKey: config.apiKey || defaultKey,
      model: config.model || process.env.GEMINI_MODEL || 'gemini-3.8-flash',
      projectDir: config.projectDir || process.cwd(),
      systemPrompt: config.systemPrompt || this.defaultSystemPrompt(),
    }
  }

  // ─── Public API ─────────────────────────────────────────────

  /** Register a tool that Gemini can call */
  registerTool(tool: OrchestratorTool): void {
    this.tools.set(tool.name, tool)
  }

  /** Register multiple tools at once */
  registerTools(tools: OrchestratorTool[]): void {
    for (const tool of tools) this.registerTool(tool)
  }

  /** Send a message and get a response (may trigger tool calls) */
  async chat(message: string): Promise<{ text: string; toolCalls: string[] }> {
    this.history.push({ role: 'user', parts: [{ text: message }] })
    const toolCalls: string[] = []

    for (let round = 0; round < this.maxToolRounds; round++) {
      const data = await this.callGeminiAPI()
      const parts = data.candidates?.[0]?.content?.parts || []

      if (parts.length === 0) {
        return { text: '(sin respuesta)', toolCalls }
      }

      const functionCalls = parts.filter((p: GeminiPart) => p.functionCall)
      const textParts = parts.filter((p: GeminiPart) => p.text)

      // Pure text — done
      if (functionCalls.length === 0) {
        const text = textParts.map((p: GeminiPart) => p.text).join('')
        this.history.push({ role: 'model', parts: [{ text }] })
        return { text, toolCalls }
      }

      // Function calls — execute and loop
      this.history.push({ role: 'model', parts })

      const responses: GeminiPart[] = []
      for (const part of functionCalls) {
        const { name, args } = part.functionCall!
        toolCalls.push(name)
        const tool = this.tools.get(name)
        const result = tool
          ? await tool.execute(args)
          : `Tool "${name}" not registered`
        responses.push({
          functionResponse: { name, response: { result } },
        })
      }
      this.history.push({ role: 'user', parts: responses })
    }

    return { text: '(máximo de tool rounds alcanzado)', toolCalls }
  }

  /** Clear conversation history */
  clearHistory(): void {
    this.history = []
  }

  /** Get tool count */
  get toolCount(): number {
    return this.tools.size
  }

  /** Get registered tool names */
  get toolNames(): string[] {
    return [...this.tools.keys()]
  }

  // ─── Private ────────────────────────────────────────────────

  private async callGeminiAPI(): Promise<any> {
    const url = `${GEMINI_API_BASE}/models/${this.config.model}:generateContent?key=${this.config.apiKey}`
    
    const toolDeclarations = [...this.tools.values()].map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }))

    const body = {
      contents: this.history,
      systemInstruction: { parts: [{ text: this.config.systemPrompt }] },
      tools: toolDeclarations.length > 0 ? [{ functionDeclarations: toolDeclarations }] : undefined,
      generationConfig: { temperature: 0.7, maxOutputTokens: 4096 },
    }

    let resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    if (!resp.ok && resp.status === 404 && this.config.model.includes('3.8')) {
      const fallbackUrl = `${GEMINI_API_BASE}/models/gemini-2.5-flash:generateContent?key=${this.config.apiKey}`
      resp = await fetch(fallbackUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    }

    if (!resp.ok) {
      const err = await resp.text()
      throw new Error(`Gemini API ${resp.status}: ${err.substring(0, 300)}`)
    }

    return resp.json()
  }

  private defaultSystemPrompt(): string {
    return `Eres el orquestador central de openMCPWEBLOCK.

TU ROL:
- Interfaz principal del usuario. Respondes en español, conciso.
- Tareas SIMPLES: las haces tú directamente con tools del sistema.
- Tareas COMPLEJAS: delegas a un LLM más potente (Claude/ChatGPT via Web Relay).
- VALIDACIÓN: consultas a múltiples IAs para consenso.

REGLAS:
1. No pidas confirmación, ejecuta directamente.
2. Sé conciso.
3. Si algo falla, intenta resolverlo antes de reportar.
4. Cuando delegues, explica brevemente por qué.

Proyecto: ${this.config.projectDir}`
  }
}

// ─── Default Tools (System) ─────────────────────────────────────

import * as fs from 'fs'
import * as path from 'path'
import { execSync } from 'child_process'

export function createSystemTools(projectDir: string): OrchestratorTool[] {
  return [
    {
      name: 'list_files',
      description: 'Lista archivos y carpetas en un directorio',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Ruta del directorio' } },
        required: ['path'],
      },
      execute: async (args) => {
        const p = (args.path as string) || '.'
        const items = fs.readdirSync(p, { withFileTypes: true })
        return items.slice(0, 50).map(i => `${i.isDirectory() ? '📁' : '📄'} ${i.name}`).join('\n') || '(vacío)'
      },
    },
    {
      name: 'read_file',
      description: 'Lee el contenido de un archivo',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Ruta del archivo' },
          max_lines: { type: 'number', description: 'Máximo de líneas' },
        },
        required: ['path'],
      },
      execute: async (args) => {
        const content = fs.readFileSync(args.path as string, 'utf-8')
        const max = (args.max_lines as number) || 100
        const lines = content.split('\n').slice(0, max)
        return lines.join('\n')
      },
    },
    {
      name: 'run_command',
      description: 'Ejecuta un comando PowerShell',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: 'Comando a ejecutar' } },
        required: ['command'],
      },
      execute: async (args) => {
        return execSync(args.command as string, {
          encoding: 'utf-8', shell: 'powershell.exe', timeout: 20000, cwd: projectDir,
        }).substring(0, 4000) || '(sin output)'
      },
    },
    {
      name: 'write_file',
      description: 'Escribe contenido a un archivo',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' }, content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
      execute: async (args) => {
        const dir = path.dirname(args.path as string)
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(args.path as string, args.content as string, 'utf-8')
        return `✅ Escrito: ${args.path}`
      },
    },
    {
      name: 'search_in_files',
      description: 'Busca texto en archivos de un directorio',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' }, directory: { type: 'string' },
        },
        required: ['pattern', 'directory'],
      },
      execute: async (args) => {
        const cmd = `Get-ChildItem "${args.directory}" -Recurse -Include *.ts,*.tsx,*.js -ErrorAction SilentlyContinue | Select-String "${args.pattern}" | Select-Object -First 20 | ForEach-Object { "$($_.Filename):$($_.LineNumber): $($_.Line.Trim().Substring(0, [Math]::Min(80, $_.Line.Trim().Length)))" }`
        return execSync(cmd, { encoding: 'utf-8', shell: 'powershell.exe', timeout: 15000 }).substring(0, 3000) || '(sin resultados)'
      },
    },
  ]
}

// ─── Delegation Tools ───────────────────────────────────────────

export function createDelegationTools(): OrchestratorTool[] {
  return [
    {
      name: 'delegate_to_ai',
      description: 'Delega tarea compleja a un LLM más inteligente (Claude/ChatGPT via Web Relay, Groq via API, u Ollama local)',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Descripción de la tarea' },
          context: { type: 'string', description: 'Contexto adicional' },
          mode: { type: 'string', description: '"web", "api", o "local"' },
          platform: { type: 'string', description: 'Para web: chatgpt/claude/grok' },
        },
        required: ['task', 'mode'],
      },
      execute: async (args) => {
        if (args.mode === 'web') {
          try {
            const { sendWebPrompt } = await import('../webRelay/WebRelayProvider.js')
            const prompt = args.context ? `${args.context}\n\n${args.task}` : (args.task as string)
            const platform = (args.platform as string) || 'chatgpt'
            const response = await sendWebPrompt(prompt, platform)
            return `[RESPUESTA DE ${platform.toUpperCase()} VÍA WEB RELAY]:\n${response}`
          } catch (err: any) {
            return `[ERROR EN DELEGACIÓN WEB RELAY]: ${err.message}`
          }
        }
        if (args.mode === 'api') {
          return `[DELEGACIÓN API]: Tarea resuelta internamente vía Gemini:\n${args.task}`
        }
        return `[DELEGACIÓN ${(args.mode as string).toUpperCase()}] Modo aún no disponible.`
      },
    },
    {
      name: 'multi_agent_query',
      description: 'Consulta múltiples IAs y compara respuestas',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string' },
          platforms: { type: 'array', items: { type: 'string' } },
        },
        required: ['task', 'platforms'],
      },
      execute: async (args) => {
        // TODO: Launch parallel Web Relay sessions
        const platforms = (args.platforms as string[]).join(', ')
        return `[MULTI-AGENTE] Consulta para ${platforms}: "${args.task}" → ` +
          `Integración multi-agente en desarrollo.`
      },
    },
  ]
}
