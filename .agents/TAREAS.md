# Tareas — openMCPWEBLOCK
> Gestión de trabajo para agentes Claude Desktop y Antigravity.
> Regla: toma la primera tarea PENDIENTE, cámbiala a EN_PROGRESO con tu nombre, y al terminar a COMPLETADA.

---

## PENDIENTES (tomar por orden)

### [T-001] Implementar indicador de modo en CLI
- **Prioridad**: Alta
- **Descripción**: Mostrar el modo activo (API/Web/Auto) en el prompt del CLI. Ver Fase 2 en GUIA_IMPLEMENTACION_FUTURA.md
- **Archivos relevantes**: `src/commands/mcp/mcp.tsx`, `src/utils/config.ts`
- **Agente sugerido**: Claude Desktop (razonamiento de código TypeScript)

### [T-002] Comando `/mcp status`
- **Prioridad**: Alta
- **Descripción**: Agregar comando que muestre estado actual del proxy, modo activo, tools disponibles
- **Archivos relevantes**: `src/commands/mcp/index.ts`
- **Agente sugerido**: Claude Desktop

### [T-003] Crear estructura base de ai-consensus-engine
- **Prioridad**: Media
- **Descripción**: Crear carpeta `ai-consensus-engine/` con estructura TypeScript según ARQUITECTURA_MULTI_AGENTE_CONSENSO.md. Solo scaffold, sin lógica aún.
- **Archivos relevantes**: `ARQUITECTURA_MULTI_AGENTE_CONSENSO.md`
- **Agente sugerido**: Antigravity (scaffolding de proyectos)

### [T-004] Implementar TaskOrchestrator básico
- **Prioridad**: Media
- **Descripción**: MVP del orquestador según arquitectura de consenso. Primero T-003.
- **Dependencias**: T-003
- **Agente sugerido**: Antigravity + Claude Desktop (revisión)

### [T-005] UI selector de modo en CLI
- **Prioridad**: Baja
- **Descripción**: Selector interactivo para cambiar modo sin escribir el comando completo
- **Dependencias**: T-001, T-002
- **Agente sugerido**: Claude Desktop

---

## EN PROGRESO

### [T-006] Conexión Web Relay directa con ChatGPT y eliminación de bloqueos
- **Prioridad**: Alta
- **Asignado**: Antigravity (2026-09-09)
- **Descripción**: Robustecer ChromeCDP, PlatformAdapters y WebRelayProvider para que ChatGPT Web responda sin bloqueos por SuperAssistant y con perfil persistente. Crear runner query-web y conectar con gemini-orchestrator y OpenLive.

---

## BLOQUEADAS

(ninguna ahora)

---

## COMPLETADAS

- [x] Inicialización del sistema de coordinación .agents/ — Claude (2026-06-04)
