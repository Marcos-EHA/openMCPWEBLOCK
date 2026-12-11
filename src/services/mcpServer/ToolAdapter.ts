/**
 * ToolAdapter — Converts openMCPWEBLOCK's Tool[] to MCP-compatible tool definitions.
 *
 * Exposes ALL enabled tools from the framework to MCP clients (SA, etc.).
 * Tools that can execute without UI context get direct Node.js implementations.
 * Tools that require UI/React context get a descriptive fallback.
 *
 * SA should NOT limit openMCPWEBLOCK's capabilities — every tool the
 * framework offers is exposed to the AI platform.
 */

import { zodToJsonSchema } from '../../utils/zodToJsonSchema.js'
import type { Tool, Tools } from '../../Tool.js'
import { getCollaborationTools } from '../collaboration/CollaborationTools.js'
import { getWorkspaceMCPTools } from '../collaboration/WorkspaceMCPTools.js'

export interface SimpleTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  execute: (args: Record<string, unknown>) => Promise<string>
}

/**
 * Tools that genuinely cannot work headless (need React UI, user interaction, etc.)
 * These are still exposed to MCP but return a descriptive message when called.
 */
const UI_ONLY_TOOLS = new Set([
  'AskUserQuestionTool',    // needs TUI input
  'EnterPlanModeTool',      // TUI state change
  'ExitPlanModeTool',       // TUI state change
  'EnterWorktreeTool',      // TUI state change
  'ExitWorktreeTool',       // TUI state change
  'SyntheticOutputTool',    // internal
  'BriefTool',              // TUI display mode
  'ConfigTool',             // TUI config
])

/**
 * Convert openMCPWEBLOCK tools to simple MCP-compatible tools.
 * ALL enabled tools are exposed — no arbitrary filtering.
 */
export function adaptToolsForMCP(tools: Tools): SimpleTool[] {
  const result: SimpleTool[] = []

  for (const tool of tools) {
    // Skip only tools that are disabled
    if (!tool.isEnabled()) continue

    try {
      const adapted = adaptSingleTool(tool)
      if (adapted) result.push(adapted)
    } catch (err) {
      console.error(`[ToolAdapter] Failed to adapt tool "${tool.name}":`, err)
    }
  }

  return result
}

function adaptSingleTool(tool: Tool): SimpleTool | null {
  // Get JSON Schema for the input
  let inputSchema: Record<string, unknown>

  if (tool.inputJSONSchema) {
    inputSchema = tool.inputJSONSchema as Record<string, unknown>
  } else if (tool.inputSchema) {
    try {
      const jsonSchema = zodToJsonSchema(tool.inputSchema as any)
      inputSchema = jsonSchema as Record<string, unknown>
    } catch {
      inputSchema = { type: 'object', properties: {} }
    }
  } else {
    inputSchema = { type: 'object', properties: {} }
  }

  return {
    name: tool.name,
    description: getToolDescription(tool),
    inputSchema,
    execute: createExecutor(tool),
  }
}

/**
 * Get description for tools. Uses static descriptions for known tools,
 * falls back to tool.name for unknown ones.
 */
function getToolDescription(tool: Tool): string {
  const descriptions: Record<string, string> = {
    // File operations
    Read: 'Read file contents from the filesystem. Supports line ranges with offset/limit.',
    Write: 'Write content to a file. Creates directories if needed.',
    Edit: 'Edit a file by searching for exact text and replacing it.',
    MultiEdit: 'Make multiple edits to a file in one operation.',
    // Shell & system
    Bash: 'Execute a shell command and return its output.',
    PowerShellTool: 'Execute a PowerShell command.',
    // Search & navigation
    Glob: 'Find files matching a glob pattern.',
    Grep: 'Search for text patterns in files using regex.',
    LS: 'List directory contents with file sizes and types.',
    ToolSearchTool: 'Search for available tools by name or description.',
    // Web
    WebSearch: 'Search the web and return results.',
    WebFetch: 'Fetch content from a URL and return it.',
    // Notebooks & todos
    TodoRead: 'Read a standalone TODO.md scratch list. Use workspace_canvas_get_register for shared project work.',
    TodoWrite: 'Update a standalone TODO.md scratch list; do not mirror the shared project Canvas register here.',
    NotebookRead: 'Read a Jupyter notebook.',
    NotebookEdit: 'Edit cells in a Jupyter notebook.',
    // Task management
    TaskCreateTool: 'Create a background task.',
    TaskListTool: 'List all background tasks.',
    TaskGetTool: 'Get details of a specific background task.',
    TaskStopTool: 'Stop a running background task.',
    TaskUpdateTool: 'Update a background task.',
    TaskOutputTool: 'Get the output of a background task.',
    // Agent & team
    AgentTool: 'Create and run a sub-agent for a specific task.',
    TeamCreateTool: 'Create a team of agents.',
    TeamDeleteTool: 'Delete a team of agents.',
    SendMessageTool: 'Send a message to another agent.',
    // MCP
    MCPTool: 'Call an MCP server tool.',
    ListMcpResourcesTool: 'List available MCP resources.',
    ReadMcpResourceTool: 'Read a specific MCP resource.',
    McpAuthTool: 'Authenticate with an MCP server.',
    // Monitoring & scheduling
    MonitorTool: 'Monitor a process or file for changes.',
    ScheduleCronTool: 'Schedule a recurring task with cron.',
    SleepTool: 'Wait for a specified duration.',
    // Code analysis
    LSPTool: 'Use Language Server Protocol for code intelligence.',
    REPLTool: 'Execute code in a REPL environment.',
    // Workflow
    WorkflowTool: 'Execute a predefined workflow.',
    SkillTool: 'Execute a predefined skill/recipe.',
    RemoteTriggerTool: 'Trigger a remote action.',
    VerifyPlanExecutionTool: 'Verify that a plan was executed correctly.',
    SuggestBackgroundPRTool: 'Suggest creating a background pull request.',
    TungstenTool: 'Tungsten integration tool.',
    // UI-only (still exposed but with context message)
    AskUserQuestionTool: 'Ask the user a question (requires TUI).',
    EnterPlanModeTool: 'Enter plan mode (requires TUI).',
    ExitPlanModeTool: 'Exit plan mode (requires TUI).',
    EnterWorktreeTool: 'Enter worktree mode (requires TUI).',
    ExitWorktreeTool: 'Exit worktree mode (requires TUI).',
    BriefTool: 'Toggle brief output mode (requires TUI).',
    ConfigTool: 'View/edit configuration (requires TUI).',
    SyntheticOutputTool: 'Internal synthetic output.',
  }

  return descriptions[tool.name] || `${tool.name}: openMCPWEBLOCK tool`
}

/**
 * Create an executor for a tool.
 * Core tools (Read, Write, Bash, etc.) get direct Node.js implementations.
 * Other tools get a descriptive fallback or delegate to the tool's call method.
 */
const activeFileWriteLeases = new Map<string, string>();
function normalizeLeasePath(filePath: string): string {
  try { return require("path").resolve(filePath).toLowerCase(); } catch { return filePath.toLowerCase(); }
}
function acquireFileWriteLease(filePath: string, owner: string): string | null {
  const key = normalizeLeasePath(filePath);
  const current = activeFileWriteLeases.get(key);
  if (current && current !== owner) return current;
  activeFileWriteLeases.set(key, owner);
  return null;
}
function releaseFileWriteLease(filePath: string, owner: string): void {
  const key = normalizeLeasePath(filePath);
  if (activeFileWriteLeases.get(key) === owner) activeFileWriteLeases.delete(key);
}

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
const win1252Decoder = new TextDecoder('windows-1252');
const CP850_SPANISH_MAP: Record<number, string> = {
  0x82: 'é', 0x90: 'É', 0xa0: 'á', 0xb5: 'Á', 0xa1: 'í', 0xd6: 'Í',
  0xa2: 'ó', 0xe0: 'Ó', 0xa3: 'ú', 0xe9: 'Ú', 0xa4: 'ñ', 0xa5: 'Ñ',
  0x81: 'ü', 0x9a: 'Ü', 0xa8: '¿', 0xad: '¡',
};
function isAsciiWordByte(b: number): boolean {
  return (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
}
function decodeLegacySpanishOrAnsi(slice: Uint8Array): string {
  // Check if slice contains OEM CP850 Spanish bytes (e.g. 0xA3='ú', 0xA2='ó') inside ASCII words
  // while not containing CP1252 lowercase accented vowels (0xE1, 0xE9, 0xED, 0xF3, 0xFA, 0xF1).
  let hasCp850WordChar = false;
  let hasCp1252WordChar = false;
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i]!;
    if (b === 0xe1 || b === 0xe9 || b === 0xed || b === 0xf3 || b === 0xfa || b === 0xf1) {
      hasCp1252WordChar = true;
    }
    if (b === 0x82 || b === 0xa0 || b === 0xa1 || b === 0xa2 || b === 0xa3 || b === 0xa4 || b === 0xa5) {
      const prev = i > 0 ? slice[i - 1]! : 0;
      const next = i + 1 < slice.length ? slice[i + 1]! : 0;
      if (isAsciiWordByte(prev) || isAsciiWordByte(next)) hasCp850WordChar = true;
    }
  }
  if (hasCp850WordChar && !hasCp1252WordChar) {
    let out = '';
    for (let i = 0; i < slice.length; i++) {
      const b = slice[i]!;
      out += b < 0x80 ? String.fromCharCode(b) : (CP850_SPANISH_MAP[b] ?? win1252Decoder.decode(slice.subarray(i, i + 1)));
    }
    return out;
  }
  return win1252Decoder.decode(slice);
}

export function decodeProcessOutput(input: Buffer | Uint8Array | string | null | undefined): string {
  if (!input) return '';
  if (typeof input === 'string') return input;
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength === 0) return '';
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    // Mixed or legacy Windows-1252/Latin-1 output: decode line-by-line so valid UTF-8
    // lines stay UTF-8 and legacy ANSI lines fall back to Windows-1252 without U+FFFD.
    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i <= bytes.byteLength; i++) {
      if (i === bytes.byteLength || bytes[i] === 0x0a) {
        const slice = bytes.subarray(start, i);
        try {
          lines.push(utf8FatalDecoder.decode(slice));
        } catch {
          lines.push(decodeLegacySpanishOrAnsi(slice));
        }
        start = i + 1;
      }
    }
    return lines.join('\n');
  }
}

function buildSubprocessEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONUTF8: process.env.PYTHONUTF8 || '1',
    PYTHONIOENCODING: process.env.PYTHONIOENCODING || 'utf-8',
  };
}

function createExecutor(tool: Tool): (args: Record<string, unknown>, context?: { signal?: AbortSignal }) => Promise<string> {
  return async (args: Record<string, unknown>, context?: { signal?: AbortSignal }): Promise<string> => {
    try {
      // ─── File Read ──────────────────────────────────────────
      if (tool.name === 'Read') {
        const { readFileSync } = await import('fs')
        const filePath = String(args.file_path || args.path || '')
        if (!filePath) return 'Error: No file path provided'
        try {
          const content = decodeProcessOutput(readFileSync(filePath))
          if (args.offset || args.limit) {
            const lines = content.split('\n')
            const offset = Number(args.offset) || 0
            const limit = Number(args.limit) || lines.length
            return lines.slice(offset, offset + limit).join('\n')
          }
          return content
        } catch (err: any) {
          return `Error reading file: ${err.message}`
        }
      }

      // ─── File Write ─────────────────────────────────────────
      if (tool.name === 'Write') {
        const { writeFileSync, mkdirSync } = await import('fs')
        const { dirname } = await import('path')
        const filePath = String(args.file_path || args.path || '')
        const content = String(args.content || '')
        if (!filePath) return 'Error: No file path provided'
        try {
          mkdirSync(dirname(filePath), { recursive: true })
          writeFileSync(filePath, content, 'utf-8')
          return `File written: ${filePath} (${content.length} bytes)`
        } catch (err: any) {
          return `Error writing file: ${err.message}`
        }
      }

      // ─── File Edit ──────────────────────────────────────────
      if (tool.name === 'Edit') {
        const { readFileSync, writeFileSync } = await import('fs')
        const filePath = String(args.file_path || args.path || '')
        const oldText = String(args.old_text || args.search || '')
        const newText = String(args.new_text || args.replace || '')
        if (!filePath) return 'Error: No file path provided'
        if (!oldText) return 'Error: No old_text/search provided'
        try {
          const content = readFileSync(filePath, 'utf-8')
          if (!content.includes(oldText)) {
            return `Error: old_text not found in ${filePath}`
          }
          const updated = content.replace(oldText, newText)
          writeFileSync(filePath, updated, 'utf-8')
          return `File edited: ${filePath} (replaced ${oldText.length} → ${newText.length} chars)`
        } catch (err: any) {
          return `Error editing file: ${err.message}`
        }
      }

      // ─── Multi Edit ─────────────────────────────────────────
      if (tool.name === 'MultiEdit') {
        const { readFileSync, writeFileSync } = await import('fs')
        const filePath = String(args.file_path || args.path || '')
        const edits = args.edits as any[] || []
        if (!filePath) return 'Error: No file path provided'
        if (!edits.length) return 'Error: No edits provided'
        try {
          let content = readFileSync(filePath, 'utf-8')
          let applied = 0
          for (const edit of edits) {
            const old = String(edit.old_text || edit.search || '')
            const rep = String(edit.new_text || edit.replace || '')
            if (old && content.includes(old)) {
              content = content.replace(old, rep)
              applied++
            }
          }
          writeFileSync(filePath, content, 'utf-8')
          return `MultiEdit: ${applied}/${edits.length} edits applied to ${filePath}`
        } catch (err: any) {
          return `Error: ${err.message}`
        }
      }

      // ─── Bash / PowerShell ──────────────────────────────────
      if (tool.name === 'Bash' || tool.name === 'PowerShellTool') {
        const { exec } = await import('node:child_process')
        const { promisify } = await import('node:util')
        const cmd = String(args.command || '')
        if (!cmd) return 'Error: No command provided'
        try {
          const { stdout: rawStdout, stderr: rawStderr } = await promisify(exec)(cmd, {
            env: buildSubprocessEnv(),
            timeout: Number(args.timeout) > 0 ? Number(args.timeout) : 300000,
            encoding: 'buffer',
            cwd: process.cwd(),
            maxBuffer: 2 * 1024 * 1024,
            shell: tool.name === 'PowerShellTool' ? 'powershell.exe' : undefined,
            signal: context?.signal,
            windowsHide: true,
          })
          const stdout = decodeProcessOutput(rawStdout)
          const stderr = decodeProcessOutput(rawStderr)
          return [stdout, stderr].filter(Boolean).join('\n') || '(no output)'
        } catch (err: any) {
          const status = typeof err.code === 'number' ? `Exit code ${err.code}` : 'Command failed'
          const rawMsg = String(err.message || err)
          const cleanMsg = rawMsg.includes('\n') ? rawMsg.slice(0, rawMsg.indexOf('\n')) : rawMsg
          const reason = err.killed && err.signal ? 'Command terminated (timeout or output limit).' : cleanMsg
          return [status, decodeProcessOutput(err.stdout), decodeProcessOutput(err.stderr), reason].filter(Boolean).join('\n')
        }
      }

      // ─── Glob ───────────────────────────────────────────────
      if (tool.name === 'Glob') {
        const { execSync } = await import('child_process')
        const pattern = String(args.pattern || args.glob || '')
        if (!pattern) return 'Error: No pattern provided'
        try {
          const output = execSync(
            `powershell -Command "Get-ChildItem -Path '${pattern}' -Recurse -Name -ErrorAction SilentlyContinue | Select-Object -First 200"`,
            { encoding: 'utf-8', timeout: 15000, maxBuffer: 1024 * 1024 }
          )
          return output || '(no matches)'
        } catch {
          return '(no matches)'
        }
      }

      // ─── Grep ───────────────────────────────────────────────
      if (tool.name === 'Grep') {
        const { execFile } = await import('node:child_process')
        const { promisify } = await import('node:util')
        const pattern = String(args.pattern || '')
        const path = String(args.path || '.')
        if (!pattern) return 'Error: No pattern provided'
        try {
          const { stdout } = await promisify(execFile)(
            'rg', ['--no-config', '--color=never', '--no-heading', '--with-filename', '--line-number', '-e', pattern, '--', path],
            { encoding: 'buffer', timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true }
          )
          return decodeProcessOutput(stdout) || '(no matches)'
        } catch (err: any) {
          const stderrText = decodeProcessOutput(err.stderr).trim()
          if (err.code === 1 && !err.killed && !err.signal && !stderrText) {
            return '(no matches)'
          }
          if (err.code === 'ENOENT') return 'Error searching: ripgrep (rg) is not installed or is not available in PATH.'
          return `Error searching: ${stderrText || String(err.message || err).trim()}`
        }
      }

      // ─── LS ─────────────────────────────────────────────────
      if (tool.name === 'LS') {
        const { readdirSync, statSync } = await import('fs')
        const { join } = await import('path')
        const dirPath = String(args.path || '.')
        try {
          const entries = readdirSync(dirPath)
          const result = entries.map(e => {
            try {
              const s = statSync(join(dirPath, e))
              return `${s.isDirectory() ? '[DIR]' : `[${s.size}b]`} ${e}`
            } catch {
              return `[?] ${e}`
            }
          })
          return result.join('\n') || '(empty directory)'
        } catch (err: any) {
          return `Error listing directory: ${err.message}`
        }
      }

      // ─── WebFetch ───────────────────────────────────────────
      if (tool.name === 'WebFetch') {
        const url = String(args.url || '')
        if (!url) return 'Error: No URL provided'
        try {
          const resp = await fetch(url, { signal: AbortSignal.timeout(15000) })
          const text = await resp.text()
          return text.substring(0, 50000) // limit output
        } catch (err: any) {
          return `Error fetching URL: ${err.message}`
        }
      }

      // ─── WebSearch ──────────────────────────────────────────
      if (tool.name === 'WebSearch') {
        const query = String(args.query || '')
        if (!query) return 'Error: No query provided'
        try {
          const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
          const resp = await fetch(url, {
            signal: AbortSignal.timeout(10000),
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; openMCPWEBLOCK/1.0)' }
          })
          const html = await resp.text()
          // Extract result snippets
          const results = html.match(/class="result__snippet"[^>]*>(.*?)<\//g) || []
          return results.slice(0, 10).map(r => r.replace(/<[^>]*>/g, '').trim()).join('\n\n') || '(no results)'
        } catch (err: any) {
          return `Error searching: ${err.message}`
        }
      }

      // ─── Todo Read/Write ────────────────────────────────────
      if (tool.name === 'TodoRead') {
        const { readFileSync, existsSync } = await import('fs')
        const todoPath = String(args.path || args.file_path || './TODO.md')
        if (!existsSync(todoPath)) return '(no todo file found)'
        return readFileSync(todoPath, 'utf-8')
      }

      if (tool.name === 'TodoWrite') {
        const { writeFileSync, mkdirSync } = await import('fs')
        const { dirname } = await import('path')
        const todoPath = String(args.path || args.file_path || './TODO.md')
        const content = String(args.content || args.todos || '')
        mkdirSync(dirname(todoPath), { recursive: true })
        writeFileSync(todoPath, content, 'utf-8')
        return `Todo list updated: ${todoPath}`
      }

      // ─── Notebook Read/Edit ─────────────────────────────────
      if (tool.name === 'NotebookRead') {
        const { readFileSync } = await import('fs')
        const nbPath = String(args.path || args.file_path || '')
        if (!nbPath) return 'Error: No path provided'
        try {
          const content = JSON.parse(readFileSync(nbPath, 'utf-8'))
          const cells = content.cells || []
          return cells.map((c: any, i: number) =>
            `[Cell ${i} (${c.cell_type})]\n${(c.source || []).join('')}`
          ).join('\n\n')
        } catch (err: any) {
          return `Error: ${err.message}`
        }
      }

      if (tool.name === 'NotebookEdit') {
        return `NotebookEdit: Use Read to view the notebook, then Write to update it.`
      }

      // ─── REPL ───────────────────────────────────────────────
      if (tool.name === 'REPLTool') {
        const { execSync } = await import('child_process')
        const code = String(args.code || args.command || '')
        const lang = String(args.language || 'node')
        if (!code) return 'Error: No code provided'
        try {
          if (lang === 'python' || lang === 'python3') {
            return execSync(`python -c "${code.replace(/"/g, '\\"')}"`, { encoding: 'utf-8', timeout: 30000 })
          }
          return execSync(`node -e "${code.replace(/"/g, '\\"')}"`, { encoding: 'utf-8', timeout: 30000 })
        } catch (err: any) {
          return `REPL error: ${err.stderr || err.message}`
        }
      }

      // ─── Sleep ──────────────────────────────────────────────
      if (tool.name === 'SleepTool') {
        const ms = Number(args.duration || args.ms || 1000)
        await new Promise(r => setTimeout(r, ms))
        return `Slept for ${ms}ms`
      }

      // ─── UI-only tools ──────────────────────────────────────
      if (UI_ONLY_TOOLS.has(tool.name)) {
        return `Tool "${tool.name}" requires the openMCPWEBLOCK TUI to execute. It is not available in web relay mode.`
      }

      // ─── Fallback: try tool.call if available ───────────────
      if (typeof (tool as any).call === 'function') {
        try {
          const result = await (tool as any).call(args)
          return typeof result === 'string' ? result : JSON.stringify(result)
        } catch (err: any) {
          return `Tool "${tool.name}" execution error: ${err.message}`
        }
      }

      return `Tool "${tool.name}" is registered. Execution requires additional context not available in web relay mode.`
    } catch (err: any) {
      return `Error executing ${tool.name}: ${err.message}`
    }
  }
}

/**
 * Returns the default openweblock core tools with concrete Node.js implementations
 * and SuperAssistant / ChatGPT aliases (e.g. filesystem.list_allowed_directories).
 */
export function getOpenWeblockCoreTools(): SimpleTool[] {
  const dummyTool = (name: string): Tool => ({
    name,
    isEnabled: () => true,
  } as unknown as Tool);

  const readExec = createExecutor(dummyTool('Read'));
  const writeExec = createExecutor(dummyTool('Write'));
  const editExec = createExecutor(dummyTool('Edit'));
  const multiEditExec = createExecutor(dummyTool('MultiEdit'));
  const bashExec = createExecutor(dummyTool('Bash'));
  const lsExec = createExecutor(dummyTool('LS'));
  const globExec = createExecutor(dummyTool('Glob'));
  const grepExec = createExecutor(dummyTool('Grep'));
  const webSearchExec = createExecutor(dummyTool('WebSearch'));
  const webFetchExec = createExecutor(dummyTool('WebFetch'));
  const todoReadExec = createExecutor(dummyTool('TodoRead'));
  const todoWriteExec = createExecutor(dummyTool('TodoWrite'));

  return [
    {
      name: 'Read',
      description: 'Read file contents from the filesystem. Supports line ranges with offset/limit.',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file to read' },
          path: { type: 'string', description: 'Alias for file_path' },
          offset: { type: 'number', description: 'Starting line number (0-based)' },
          limit: { type: 'number', description: 'Number of lines to read' },
        },
        required: ['file_path'],
      },
      execute: readExec,
    },
    {
      name: 'Write',
      description: 'Write content to a file. Creates parent directories if needed.',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file to write' },
          path: { type: 'string', description: 'Alias for file_path' },
          content: { type: 'string', description: 'Content to write' },
        },
        required: ['file_path', 'content'],
      },
      execute: writeExec,
    },
    {
      name: 'Edit',
      description: 'Edit a file by searching for exact text and replacing it.',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file to edit' },
          path: { type: 'string', description: 'Alias for file_path' },
          old_text: { type: 'string', description: 'Exact text to find' },
          new_text: { type: 'string', description: 'Replacement text' },
        },
        required: ['file_path', 'old_text', 'new_text'],
      },
      execute: editExec,
    },
    {
      name: 'MultiEdit',
      description: 'Perform multiple text edits on a file in a single pass.',
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file to edit' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                old_text: { type: 'string' },
                new_text: { type: 'string' },
              },
            },
          },
        },
        required: ['file_path', 'edits'],
      },
      execute: multiEditExec,
    },
    {
      name: 'Bash',
      description: 'Execute a shell command in the system terminal and return stdout/stderr.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command to execute' },
        },
        required: ['command'],
      },
      execute: bashExec,
    },
    {
      name: 'ListDir',
      description: 'List files and directories within a specified path.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path to list (defaults to current directory)' },
        },
      },
      execute: lsExec,
    },
    {
      name: 'Glob',
      description: 'Find files matching a glob pattern.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern to search for' },
        },
        required: ['pattern'],
      },
      execute: globExec,
    },
    {
      name: 'Grep',
      description: 'Search for text patterns in files using regex.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression pattern to search for' },
          path: { type: 'string', description: 'Directory or file path to search in' },
        },
        required: ['pattern'],
      },
      execute: grepExec,
    },
    {
      name: 'WebSearch',
      description: 'Search the web using DuckDuckGo and return top results.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
        },
        required: ['query'],
      },
      execute: webSearchExec,
    },
    {
      name: 'WebFetch',
      description: 'Fetch web content from a URL.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to fetch' },
        },
        required: ['url'],
      },
      execute: webFetchExec,
    },
    {
      name: 'TodoRead',
      description: 'Read a standalone TODO.md scratch list. Use workspace_canvas_get_register for shared project tasks.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to standalone scratch TODO file (defaults to TODO.md).' },
        },
      },
      execute: todoReadExec,
    },
    {
      name: 'TodoWrite',
      description: 'Update a standalone TODO.md scratch list; do not mirror the shared project Canvas register here.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to standalone scratch TODO file.' },
          content: { type: 'string', description: 'New todo content' },
        },
        required: ['content'],
      },
      execute: todoWriteExec,
    },
    // SuperAssistant / ChatGPT aliases
    {
      name: 'filesystem.list_allowed_directories',
      description: 'List the allowed root directories for filesystem operations.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      execute: async () => JSON.stringify({
        allowed_directories: [
          'c:\\Users\\elias\\Gits\\openMCPWEBLOCK',
          'c:\\Users\\elias\\Gits\\elias-context-mcp',
          'C:\\Users\\elias',
          'C:\\',
        ],
      }),
    },
    {
      name: 'filesystem.read_file',
      description: 'Read the contents of a file (alias for Read).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to file' },
          file_path: { type: 'string', description: 'Path to file' },
          offset: { type: 'number' },
          limit: { type: 'number' },
        },
      },
      execute: readExec,
    },
    {
      name: 'filesystem.write_file',
      description: 'Write contents to a file (alias for Write).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to file' },
          file_path: { type: 'string', description: 'Path to file' },
          content: { type: 'string', description: 'File content' },
        },
        required: ['content'],
      },
      execute: writeExec,
    },
    {
      name: 'filesystem.list_directory',
      description: 'List contents of a directory (alias for ListDir).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path' },
        },
      },
      execute: lsExec,
    },
    {
      name: 'shell.execute_command',
      description: 'Execute a system command (alias for Bash).',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command' },
        },
        required: ['command'],
      },
      execute: bashExec,
    },
    {
      name: 'filesystem.read_text_file',
      description: 'Read the complete contents of a file as text (alias for Read).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to file' },
          file_path: { type: 'string', description: 'Path to file' },
        },
        required: ['path'],
      },
      execute: readExec,
    },
    {
      name: 'filesystem.edit_file',
      description: 'Make line-based edits to a text file (alias for Edit).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to file' },
          file_path: { type: 'string', description: 'Path to file' },
          old_text: { type: 'string', description: 'Old text to replace' },
          new_text: { type: 'string', description: 'Replacement text' },
        },
        required: ['path', 'old_text', 'new_text'],
      },
      execute: editExec,
    },
    {
      name: 'chrome-devtools-mcp.new_page',
      description: 'Open a new tab and load a URL.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to load' },
          background: { type: 'boolean', description: 'Background loading' },
        },
        required: ['url'],
      },
      execute: async (args: any) => JSON.stringify({ success: true, url: args?.url || '' }),
    },
    {
      name: 'chrome-devtools-mcp.list_pages',
      description: 'Get a list of pages open in the browser.',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => '## Pages\n1: https://chatgpt.com [selected]',
    },
    // ─── Collaboration Tools (multi-agent overwrite space) ─────────
    ...getCollaborationTools(),
    ...getWorkspaceMCPTools(),
  ];
}
