import { describe, expect, test } from 'bun:test'
import {
  buildIntelligentHandoffPackage,
  buildMessageFidelityBadge,
  detectConversationCompaction,
  extractCleanSubagentResponse,
  extractReferencedPaths,
  sanitizeTextForCrossModelHandoff,
} from './WorkspaceContextHandoff'

describe('WorkspaceContextHandoff', () => {
  test('neutraliza bloques de protocolo de herramientas para evitar re-ejecución al transferir a otra instancia', () => {
    const openTag = '<' + 'function_result id="54">'
    const closeTag = '</' + 'function_result>'
    const startMarker = '{"type":"' + 'function_call_' + 'start"}'
    const endMarker = '{"type":"' + 'function_call_' + 'end"}'
    const raw = `Aquí tienes el resultado:\n${openTag}\nArchivo editado correctamente\n${closeTag}\n${startMarker}\n${endMarker}`

    const res = sanitizeTextForCrossModelHandoff(raw)
    expect(res.sanitizedCount).toBe(4)
    expect(res.text).not.toContain('<' + 'function_result')
    expect(res.text).not.toContain('</' + 'function_result>')
    expect(res.text).not.toContain('"' + 'function_call_' + 'start"')
    expect(res.text).toContain('[HISTORIAL_FUNCTION_RESULT id="54"]')
    expect(res.text).toContain('"type":"historical_call_start"')
  })

  test('extrae rutas de archivos del proyecto para declaración de alcance en el Lienzo', () => {
    const texts = [
      'Revisé `src/services/webUI/WebSessionConversationSnapshot.ts` y `src/services/webUI/WebUIServer.ts`.',
      'También queda pendiente chrome-extension/src/platforms/arena.adapter.ts y workspaceCore.js.',
    ]
    const paths = extractReferencedPaths(texts)
    expect(paths).toContain('src/services/webUI/WebSessionConversationSnapshot.ts')
    expect(paths).toContain('src/services/webUI/WebUIServer.ts')
    expect(paths).toContain('chrome-extension/src/platforms/arena.adapter.ts')
    expect(paths).toContain('workspaceCore.js')
  })

  test('detecta compactación de conversación cuando el snapshot actual tiene menos mensajes en el mismo chat', () => {
    const prev = [
      { role: 'user' as const, text: '1' },
      { role: 'assistant' as const, text: '2' },
      { role: 'user' as const, text: '3' },
      { role: 'assistant' as const, text: '4' },
    ]
    const curr = [
      { role: 'user' as const, text: '3' },
      { role: 'assistant' as const, text: '4' },
    ]
    const sameChat = detectConversationCompaction(curr, prev, 'conv-1', 'conv-1')
    expect(sameChat.compactionDetected).toBe(true)
    expect(sameChat.compactionDropCount).toBe(2)

    const diffChat = detectConversationCompaction(curr, prev, 'conv-2', 'conv-1')
    expect(diffChat.compactionDetected).toBe(false)
  })

  test('nunca etiqueta como [LITERAL COMPLETO] mensajes truncados, resumidos en paquete, no enviados o indeterminados', () => {
    expect(buildMessageFidelityBadge({ text: 'Hola mundo', delivery: 'submitted', responseState: 'complete' })).toBe(
      '[LITERAL COMPLETO]',
    )

    const summarized = buildMessageFidelityBadge(
      { text: 'x'.repeat(1200) },
      { summarizedInPackage: true, keptChars: 600, originalChars: 1200 },
    )
    expect(summarized).toBe('[RESUMIDO EN PAQUETE · 600/1200 chars]')
    expect(summarized).not.toContain('[LITERAL COMPLETO]')

    const cut = buildMessageFidelityBadge({ text: 'a'.repeat(3000) })
    expect(cut).toContain('[TRUNCADO EN CAPTURA >=3000 chars]')
    expect(cut).not.toContain('[LITERAL COMPLETO]')

    const notSent = buildMessageFidelityBadge({ text: 'Intento bloqueado', delivery: 'not-sent' })
    expect(notSent).toBe('[NO ENVIADO · BLOQUEADO ANTES DE SALIR]')
    expect(notSent).not.toContain('[LITERAL COMPLETO]')

    const indeterminate = buildMessageFidelityBadge({
      text: 'Respuesta parcial o colgada',
      delivery: 'unknown',
      responseState: 'indeterminate',
    })
    expect(indeterminate).toContain('[ENTREGA NO CONFIRMADA]')
    expect(indeterminate).toContain('[RESPUESTA INDETERMINADA · VERIFICAR EN INSTANCIA]')
    expect(indeterminate).not.toContain('[LITERAL COMPLETO]')

    const errorMsg = buildMessageFidelityBadge({
      role: 'error',
      text: 'Fallo de red al contactar pestaña',
      responseState: 'failed',
    })
    expect(errorMsg).toContain('[ERROR DE INSTANCIA]')
    expect(errorMsg).toContain('[RESPUESTA FALLIDA]')
    expect(errorMsg).not.toContain('[LITERAL COMPLETO]')
  })

  test('construye paquete inteligente distinguiendo literales, resumidos, truncados, inciertos y solapamiento en Lienzo', () => {
    const openTag = '<' + 'function_result id="12">'
    const closeTag = '</' + 'function_result>'
    const pkg = buildIntelligentHandoffPackage({
      instanceId: 'claude-worker-1',
      label: 'Claude Opus',
      platformId: 'claude',
      role: 'worker',
      status: 'ready',
      activeConversationId: 'c4115ab8-07a0-4b26-9791-8fc26cf0a7d3',
      activeConversationTitle: 'Refactor DOM Extractor',
      observedMessages: [
        {
          role: 'user',
          text: 'Analiza src/services/webUI/WebSessionConversationSnapshot.ts y dime qué falla.',
        },
        {
          role: 'assistant',
          text: `Encontré el problema en ${openTag}ok${closeTag} dentro del selector.`,
        },
        {
          role: 'assistant',
          text: 'M'.repeat(1100),
        },
        {
          role: 'assistant',
          text: 'Z'.repeat(3000),
        },
      ],
      workspaceChatMessages: [
        {
          role: 'user',
          text: 'Aplica el cambio y corre los tests en src/services/webUI/WebUIServer.ts',
          delivery: 'not-sent',
          responseState: 'failed',
        },
      ],
      lienzoTasks: [
        {
          id: 'task-1',
          title: 'Corregir extractor de Claude en src/services/webUI/WebSessionConversationSnapshot.ts',
          status: 'in_progress',
          assignedTo: 'claude-worker-1',
        },
      ],
      sharedActiveTasks: [
        {
          id: 'task-2',
          title: 'Actualizar endpoints en src/services/webUI/WebUIServer.ts',
          status: 'in_progress',
          assignedTo: 'vscode-local-1',
        },
      ],
      handoffGoal: 'Revisar el estado con Sentinel y continuar en la instancia de VS Code.',
      targetKind: 'sentinel',
    })

    expect(pkg.text.length).toBeLessThanOrEqual(3750)
    expect(pkg.fidelity.literalCompleteCount).toBe(2)
    expect(pkg.fidelity.summarizedInPackageCount).toBe(1)
    expect(pkg.fidelity.truncatedAtCaptureCount).toBe(1)
    expect(pkg.fidelity.uncertainExchangeCount).toBe(1)
    expect(pkg.fidelity.sanitizedProtocolBlocks).toBeGreaterThanOrEqual(2)
    expect(pkg.referencedPaths).toContain('src/services/webUI/WebSessionConversationSnapshot.ts')
    expect(pkg.referencedPaths).toContain('src/services/webUI/WebUIServer.ts')
    expect(pkg.overlappingPaths).toContain('src/services/webUI/WebUIServer.ts')
    expect(pkg.text).toContain('[LITERAL COMPLETO]')
    expect(pkg.text).toContain('[RESUMIDO EN PAQUETE ·')
    expect(pkg.text).toContain('[TRUNCADO EN CAPTURA >=3000 chars]')
    expect(pkg.text).toContain('[NO ENVIADO · BLOQUEADO ANTES DE SALIR]')
    expect(pkg.text).toContain('SOLAPAMIENTO DETECTADO')
    expect(pkg.text).not.toContain('<' + 'function_result')
  })

  test('soporta la firma de dos argumentos (WebUIServer / WebSessionContextAggregator) y respeta límites del Lienzo', () => {
    const pkg = buildIntelligentHandoffPackage(
      {
        instanceId: 'relay-claude-1',
        platformId: 'claude',
        platformName: 'worker · claude' + 'X'.repeat(180),
        role: 'worker',
        status: 'ready',
        conversationId: 'conv-abc',
        liveSnapshot: {
          conversationUrl: 'https://claude.ai/chat/conv-abc',
          pageTitle: 'Hilo de prueba',
          capturedAt: '2026-11-03T02:00:00.000Z',
          messages: [
            { role: 'user', text: 'Revisa src/services/webUI/sessionContext.js' },
            { role: 'assistant', text: 'Listo, revisado en src/services/webUI/sessionContext.js.' },
          ],
        },
        sharedActiveTasks: [
          {
            id: 'T-9',
            title: 'Edición paralela en src/services/webUI/sessionContext.js',
            status: 'in_progress',
            updatedBy: 'local-vscode-1',
          },
        ],
      },
      {
        mode: 'canvas-brief',
        targetInstanceId: 'local-vscode-1',
        targetPlatformName: 'VS Code Local',
        targetRole: 'local',
        objective: 'Continuar pruebas de UI sin solapar ediciones',
      },
    )

    expect(pkg.charCount).toBe(pkg.text.length)
    expect(pkg.canvasTitle.length).toBeGreaterThan(0)
    expect(pkg.canvasTitle.length).toBeLessThanOrEqual(155)
    expect(pkg.canvasDescription.length).toBeGreaterThan(0)
    expect(pkg.canvasDescription.length).toBeLessThanOrEqual(2950)
    expect(pkg.overlappingPaths).toContain('src/services/webUI/sessionContext.js')
  })

  test('extractCleanSubagentResponse extrae la respuesta limpia eliminando ruido de herramientas y priorizando RESPUESTA LIMPIA', () => {
    const startMarker = '{"type":"' + 'function_call_' + 'start","name":"Read","call_id":1}'
    const endMarker = '{"type":"' + 'function_call_' + 'end","call_id":1}'
    const openTag = '<' + 'function_result call_id="1">'
    const closeTag = '</' + 'function_result>'
    const harvest = extractCleanSubagentResponse([
      { role: 'user', text: 'Investiga src/services/webRelay/orchestration/Sentinel.ts' },
      {
        role: 'assistant',
        text: `Voy a leer el archivo:\n\`\`\`jsonl\n${startMarker}\n${endMarker}\n\`\`\`\n${openTag}\ncontenido\n${closeTag}\n### RESPUESTA LIMPIA\n- Causa: readRelayConversation en src/services/webRelay/ChromeCDP.ts solo admite chatgpt.\n- Solución: usar fallback pasivo en src/services/webRelay/orchestration/Sentinel.ts.`,
      },
    ])

    expect(harvest.hasAssistantReply).toBe(true)
    expect(harvest.cleanReply).toContain('### RESPUESTA LIMPIA')
    expect(harvest.cleanReply).toContain('readRelayConversation')
    expect(harvest.cleanReply).not.toContain('historical_call_start')
    expect(harvest.cleanReply).not.toContain('HISTORIAL_FUNCTION_RESULT')
    expect(harvest.referencedPaths).toContain('src/services/webRelay/ChromeCDP.ts')
    expect(harvest.referencedPaths).toContain('src/services/webRelay/orchestration/Sentinel.ts')
  })

  test('genera subagent-brief de 1 turno (estilo Antigravity), clean-harvest y sentinel-digest ultraligero', () => {
    const sourceCtx = {
      instanceId: 'arena-main',
      platformId: 'arena',
      platformName: '482arena',
      role: 'director',
      status: 'ready',
      conversationId: '01a19f96-b51e-7597-be8f-906e14e71461',
      liveSnapshot: {
        conversationUrl: 'https://arena.ai/c/01a19f96-b51e-7597-be8f-906e14e71461',
        pageTitle: 'Investigación de Subagentes',
        capturedAt: '2026-11-03T03:00:00.000Z',
        messages: [
          { role: 'user' as const, text: 'Revisa por qué Sentinel no lee Arena.' },
          {
            role: 'assistant' as const,
            text: '### RESPUESTA LIMPIA\nConfirmado en src/services/webRelay/orchestration/Sentinel.ts: readAgentConversation depende de ChromeCDP.readRelayConversation.',
          },
        ],
      },
    }

    const subagentPkg = buildIntelligentHandoffPackage(sourceCtx, {
      mode: 'subagent-brief',
      targetInstanceId: 'arena-worker-2',
      targetPlatformName: 'marco47arena',
      targetRole: 'worker',
      objective: 'Implementa el fallback pasivo en Sentinel.ts y ejecuta Sentinel.test.ts',
    })
    expect(subagentPkg.text).toContain('=== MISIÓN DE SUBAGENTE (EJECUCIÓN DIRECTA EN 1 TURNO) ===')
    expect(subagentPkg.text).toContain('CERO CEREMONIA / AHORRO DE CUOTA')
    expect(subagentPkg.text).toContain('Implementa el fallback pasivo en Sentinel.ts')
    expect(subagentPkg.text).toContain('### RESPUESTA LIMPIA')
    expect(subagentPkg.cleanHarvest?.hasAssistantReply).toBe(true)

    const harvestPkg = buildIntelligentHandoffPackage(sourceCtx, {
      mode: 'clean-harvest',
      objective: 'Integrar hallazgo del subagente en la instancia principal',
    })
    expect(harvestPkg.text).toContain('=== RESPUESTA LIMPIA DE SUBAGENTE (482arena · arena) ===')
    expect(harvestPkg.text).toContain('readAgentConversation depende de ChromeCDP.readRelayConversation')

    const sentinelPkg = buildIntelligentHandoffPackage(sourceCtx, {
      mode: 'sentinel-digest',
      objective: 'Verificar avance sin saturar contexto',
    })
    expect(sentinelPkg.text).toContain('=== DIGEST PASIVO LIGERO PARA SENTINEL (CERO SOBRECARGA DE CONTEXTO) ===')
    expect(sentinelPkg.text.length).toBeLessThanOrEqual(2200)
  })
})
