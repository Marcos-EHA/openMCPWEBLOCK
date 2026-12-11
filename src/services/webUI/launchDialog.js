function createLaunchDialog(initialOptions = {}) {
  const overlay = document.createElement('div')
  overlay.id = 'launch-modal'
  overlay.className = 'launch-overlay'
  overlay.innerHTML = `
    <style>
      .launch-overlay{position:fixed;inset:0;z-index:10002;display:flex;align-items:center;justify-content:center;padding:20px;background:#050914d9;color:#e4ebf7;font:13px system-ui,sans-serif}
      .launch-panel [hidden]{display:none!important}
      .launch-panel{box-sizing:border-box;width:min(780px,100%);max-height:90vh;overflow:auto;padding:20px;border:1px solid #34445f;border-radius:14px;background:#111b2c;box-shadow:0 20px 70px #0009}
      .launch-heading{position:sticky;top:-20px;z-index:2;display:flex;align-items:center;gap:8px;margin:-20px -20px 8px;padding:20px 20px 10px;background:#111b2c}
      .launch-heading h2{flex:1}
      .launch-heading button{padding:6px 9px;border:1px solid #705b36;border-radius:6px;background:#302719;color:#ffe0a0;cursor:pointer}
      .launch-log-popup{position:fixed;right:20px;bottom:20px;z-index:10001;display:flex;flex-direction:column;width:min(440px,calc(100vw - 24px));max-height:min(72vh,620px);border:1px solid #705c43;border-radius:9px;background:#15191f;color:#e5d8bd;box-shadow:0 16px 48px #000b;font-size:11px}
      .launch-log-popup[hidden]{display:none!important}
      .launch-log-popup-header{flex:none;display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #4c3c32;background:#211e1b}
      .launch-log-popup-header strong{flex:1;color:#ffe0a0;font-size:12px}
      .launch-log-popup-header button,.launch-log-popup-content>button{padding:4px 7px;border:1px solid #705b36;border-radius:5px;background:#302719;color:#ffe0a0;cursor:pointer;font:inherit}
      .launch-log-popup-content{overflow:auto;min-height:0;padding:7px 10px 10px}
      .launch-log-popup-content>[data-orchestrator-launch-status]{position:sticky;top:-7px;z-index:1;padding:5px 0;background:#15191f}
      .launch-panel h2{margin:0 0 4px;color:#d5cbff;font-size:19px}
      .launch-help{margin:4px 0 14px;color:#9baac1;font-size:12px;line-height:1.45}
      .launch-summary{margin-top:14px;padding:12px;border:1px solid #5b4a95;border-radius:9px;background:#17152a}
      .launch-summary h3{margin:0 0 7px;color:#d5cbff;font-size:13px}
      .launch-summary p{margin:4px 0;color:#dce5f4;font-size:12px;line-height:1.45}
      .launch-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
      .launch-field{display:flex;flex-direction:column;gap:5px;margin:9px 0}
      .launch-field>span,.launch-section-title{color:#aab9d0;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em}
      .launch-panel select,.launch-panel input[type=number]{box-sizing:border-box;width:100%;min-height:36px;padding:7px 9px;border:1px solid #34445f;border-radius:6px;background:#0b1321;color:#e4ebf7}
      .launch-section{margin-top:14px;padding:12px;border:1px solid #263750;border-radius:9px;background:#0d1727}
      .launch-profiles{display:grid;gap:8px;margin-top:9px}
      .launch-profile{display:grid;grid-template-columns:minmax(90px,.55fr) minmax(135px,1fr) minmax(170px,1.3fr);align-items:center;gap:9px}
      .launch-profile-name{color:#d5cbff;font-size:12px;font-weight:650}
      .launch-check{display:flex;align-items:center;gap:8px;padding:8px 4px;color:#dce5f4}
      .launch-check input{accent-color:#a995ff}
      .launch-ext{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:0 4px 8px 30px;color:#9baac1;font-size:12px}
      .launch-ext select{width:auto;min-width:210px;max-width:100%;min-height:30px;padding:4px 8px}
      .launch-ext-status{color:#9baac1}
      .launch-error{min-height:18px;margin-top:10px;color:#ff9494;white-space:pre-wrap}
      .launch-preflight{margin-top:14px;padding:12px;border:1px solid #3f4b66;border-radius:9px;background:#11182a}
      .launch-preflight[hidden]{display:none}
      .launch-preflight h3{margin:0 0 7px;color:#d5cbff;font-size:13px}
      .launch-preflight[data-verdict="ready"]{border-color:#3f8f63}
      .launch-preflight[data-verdict="caution"]{border-color:#c9a227}
      .launch-preflight[data-verdict="blocked"]{border-color:#d05a5a}
      .launch-preflight-summary{margin:0 0 8px;color:#dce5f4;font-size:12px;line-height:1.45}
      .launch-preflight-check{margin:6px 0;padding-left:8px;border-left:3px solid #3f4b66;color:#dce5f4;font-size:12px;line-height:1.45}
      .launch-preflight-check.ok{border-left-color:#3f8f63}
      .launch-preflight-check.warning{border-left-color:#c9a227}
      .launch-preflight-check.error{border-left-color:#d05a5a}
      .launch-preflight-check strong{display:block}
      .launch-preflight-check .launch-preflight-action{color:#ffd88a}
      .launch-preflight-check details{margin-top:2px;color:#9fb0cc}
      .launch-preflight-check code{white-space:pre-wrap;word-break:break-word}
      .launch-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
      .launch-actions button{padding:8px 14px;border:1px solid #425575;border-radius:7px;background:#17243a;color:#dce5f4;cursor:pointer}
      .launch-actions .launch-submit{border-color:#806ae0;background:#6b56c8;color:#fff;font-weight:700}
      .launch-actions button:disabled{opacity:.45;cursor:not-allowed}
      .launch-no-options{padding:10px 4px;color:#a9b6c9}
      .launch-history-summary{font-size:12px;color:#aab9d0}
      .launch-adapt-settings{box-sizing:border-box;width:100%;min-width:0;max-width:100%;max-height:58vh;overflow:auto}
      .launch-adapt-settings fieldset{box-sizing:border-box;min-width:0;max-width:100%}
      .launch-adapt-settings .settings-description,.launch-adapt-settings .settings-note{color:#9baac1;font-size:12px;line-height:1.45}
      .launch-adapt-settings .context-controls{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}
      .launch-adapt-settings .context-controls button,.launch-adapt-settings button{padding:7px 10px;border:1px solid #425575;border-radius:6px;background:#17243a;color:#dce5f4;cursor:pointer}
      .launch-adapt-settings select{box-sizing:border-box;width:100%;min-width:0;max-width:100%;min-height:36px;margin:4px 0 10px;padding:7px 9px;border:1px solid #34445f;border-radius:6px;background:#0b1321;color:#e4ebf7;text-overflow:ellipsis}
      .launch-adapt-settings .mcp-access-permissions{display:grid;gap:7px;margin:12px 0;padding:10px;border:1px solid #263750;border-radius:8px}
      .launch-adapt-settings .mcp-access-permissions label{color:#dce5f4}
      .launch-adapt-settings .mcp-conversation-link{display:grid;gap:7px;margin-top:14px;padding:10px;border:1px solid #263750;border-radius:8px}
      .launch-adapt-settings .mcp-participant{margin:6px 0;padding:9px;border:1px solid #263750;border-radius:7px}
      .launch-adapt-settings .mcp-participant small{display:block;color:#9baac1;margin-top:4px}
      .launch-adapt-settings .mcp-empty{color:#9baac1}
      .launch-adapt-settings .mcp-tools-details{margin-top:12px}
      .launch-adapt-settings .mcp-endpoint{overflow-wrap:anywhere;color:#b9c9e2}
      .launch-adapt-settings [data-state="offline"],.launch-adapt-settings [data-state="error"]{color:#ff9494}
      .launch-adapt-settings [data-state="online"]{color:#91e0b3}
      .launch-adapt-settings h3{margin:0 0 8px;color:#d5cbff;font-size:16px}
      .launch-adapt-settings h4{margin:12px 0 6px;color:#dce5f4}
      .launch-mode-choices{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px;margin:12px 0 16px}
      .launch-mode-choice{display:grid;gap:5px;text-align:left;padding:10px 12px;border:1px solid #34445f;border-radius:8px;background:#111c2d;color:#e4ebf7;cursor:pointer}
      .launch-mode-choice strong{font-size:13px}
      .launch-mode-choice span{font-size:11px;line-height:1.35;color:#9baac1}
      .launch-mode-choice[aria-pressed="true"]{border-color:#8b7bff;background:#211e3b}
      @media(max-width:560px){.launch-grid{grid-template-columns:1fr}.launch-profile{grid-template-columns:1fr}.launch-overlay{padding:8px}}
    </style>
    <section class="launch-panel" role="dialog" aria-modal="true" aria-labelledby="launch-title">
      <div class="launch-heading"><h2 id="launch-title">Lanzar instancias</h2><button id="launch-orchestrator-logs" type="button" aria-expanded="false" aria-controls="launch-orchestrator-log-popup" aria-label="Abrir logs del orquestador">☰ Logs</button></div>
      <p class="launch-help">Elige qué quieres iniciar y cómo participará en el Workspace. Antes de confirmar, revisa el resumen. Sentinel ya está disponible como chat residente y no necesita lanzarse como Relay; el modo agente puede preparar solo el coordinador, sin workers.</p>
      <label class="launch-field" id="launch-target-field">
        <span>Tipo de inicio</span>
        <select id="launch-target">
          <option value="relay">Equipo de trabajo web (Relay)</option>
          <option value="chrome-profile">Lanzar Relay usando una copia de Chrome</option>
          <option value="master">Cuentas Master — abrir o preparar SuperAssistant</option>
          <option value="profile-master">Perfil Maestro de navegador — iniciar sesión una vez</option>
          <option value="local">Lanzar aplicación de IA en este equipo</option>
          <option value="adapt">Gestionar instancias y conexiones existentes</option>
        </select>
      </label>
      <nav id="launch-mode-choices" class="launch-mode-choices" aria-label="Formas de inicio">
        <button class="launch-mode-choice" type="button" data-launch-target="relay" aria-pressed="true">
          <strong>Relay web</strong><span>Abre ventanas web limpias o con una sesión compatible.</span>
        </button>
        <button class="launch-mode-choice" type="button" data-launch-target="chrome-profile" aria-pressed="false">
          <strong>Copiar perfil Chrome</strong><span>Inicia Relay desde una copia aislada de tus sesiones web.</span>
        </button>
        <button class="launch-mode-choice" type="button" data-launch-target="master" aria-pressed="false">
          <strong>Sesión Master</strong><span>Abre o prepara una cuenta de una plataforma concreta.</span>
        </button>
        <button class="launch-mode-choice" type="button" data-launch-target="profile-master" aria-pressed="false">
          <strong>Perfil Maestro</strong><span>Abre un navegador persistente para iniciar sesión una vez y reutilizar copias aisladas.</span>
        </button>
        <button class="launch-mode-choice" type="button" data-launch-target="local" aria-pressed="false">
          <strong>Aplicación local</strong><span>Lanza una aplicación IA instalada en este equipo.</span>
        </button>
        <button class="launch-mode-choice" type="button" data-launch-target="adapt" aria-pressed="false">
          <strong>Adaptar instancia</strong><span>Detecta una aplicación abierta y prepara su integración compatible; no inicia otra.</span>
        </button>
      </nav>
      <div id="launch-relay-settings">
        <p class="launch-help">El modo agente inicia un equipo de instancias web independientes con SuperAssistant: un orquestador (API, Relay Web o aplicación local compatible) y los agentes de trabajo que indiques. El modo manual solo abre ventanas para conversar; no reciben tareas del Workspace.</p>
        <label class="launch-field" id="launch-coordinator-field"><span>Quién coordinará el equipo</span>
          <select id="launch-coordinator">
            <option value="api">Orquestador API — modelo de proveedor, sin ventana propia</option>
            <option value="web">Orquestador Web — Relay con SuperAssistant</option>
            <option value="local">Orquestador local — aplicación IA con chat verificado</option>
          </select>
        </label>
        <p id="launch-coordinator-help" class="launch-help"></p>
        <p id="launch-existing-web-coordinator" class="launch-help" hidden></p>
        <label class="launch-field" id="launch-api-model-field"><span>Modelo del cerebro API</span>
          <select id="launch-api-model"></select>
        </label>
        <p id="launch-api-model-help" class="launch-help">La disponibilidad y la cuota dependen de tu proyecto de Google AI; escoger un modelo no garantiza acceso gratuito. Si el proveedor lo rechaza, Workspace mostrará el error sin cambiar silenciosamente de modelo.</p>
        <div id="launch-local-coordinator-fields" class="launch-section" hidden>
          <div class="launch-section-title">Orquestador local</div>
          <p class="launch-help">Actualmente solo Antigravity tiene integración local verificada: elige una instancia y un chat, y confirma el modelo visible. OpenMCP no cambia el modelo. Otras aplicaciones locales y modelos descargables aún no se pueden seleccionar como orquestador desde aquí.</p>
          <label class="launch-field"><span>Aplicación local compatible</span><select id="launch-local-coordinator-instance"></select></label>
          <label class="launch-field"><span>Conversación existente</span><select id="launch-local-coordinator-conversation"></select></label>
          <button id="launch-local-coordinator-verify" type="button">Verificar chat y modelo</button>
          <button id="launch-local-coordinator-launch" type="button">Iniciar Antigravity</button>
          <p id="launch-local-coordinator-status" class="launch-help" aria-live="polite"></p>
        </div>
        <label class="launch-field" id="launch-coordinator-count-field"><span>Ventanas candidatas a orquestador</span><input id="launch-coordinator-count" type="number" min="1" max="19" value="1"></label>
        <div id="launch-coordinator-session-section" class="launch-section" hidden>
          <div class="launch-section-title">Sesión del orquestador Relay</div>
          <p class="launch-help">El Relay candidato coordina las tareas con SuperAssistant. Puedes usar un perfil aislado o, en ChatGPT/Claude, iniciar el Relay con una sesión Master asociada; en ambos casos el orquestador es una ventana Relay separada, no la ventana Master original. Puedes iniciar solo el orquestador y añadir workers después.</p>
          <div id="launch-coordinator-session" class="launch-profiles"></div>
        </div>
        <div class="launch-grid">
          <label class="launch-field"><span>Plataforma</span><select id="launch-platform"></select></label>
          <label class="launch-field"><span>Cómo se usarán las ventanas</span>
            <select id="launch-purpose">
              <option value="agent">Modo agente — equipo de trabajo coordinado</option>
              <option value="user">Modo manual — conversación sin asignación de tareas</option>
            </select>
          </label>
          <label class="launch-field"><span id="launch-count-label">Cantidad de agentes de trabajo</span><input id="launch-count" type="number" min="1" max="20" value="2"></label>
        </div>
        <p id="launch-platform-help" class="launch-help"></p>
        <div class="launch-section">
          <div id="launch-profiles-title" class="launch-section-title">Sesión de cada agente de trabajo</div>
          <p class="launch-help">Cada opción crea o usa una instancia Relay separada; ninguna controla la ventana normal de Chrome que ya tienes abierta.</p>
          <p id="launch-session-help" class="launch-help" aria-live="polite"></p>
          <label id="launch-profile-copy-consent" class="launch-check" hidden>
            <input id="launch-profile-copy-approved" type="checkbox">
            <span>Autorizo copiar cookies, almacenamiento y preferencias de todos los sitios del perfil Chrome seleccionado a un perfil Relay separado. Esto puede dar acceso a sesiones web almacenadas; el acceso de Google no garantiza una cuenta o suscripción válida en cada proveedor. OpenMCP solicitará el cierre normal de Chrome si sigue abierto y puede cerrar todas sus ventanas; guardaré mi trabajo antes. No se forzará el cierre.</span>
          </label>
          <div id="launch-profiles" class="launch-profiles"></div>
        </div>
      </div>
      <div id="launch-master-settings" class="launch-section" hidden>
        <div class="launch-section-title">Ventana de cuenta Master</div>
        <p class="launch-help">Una Master de ChatGPT o Claude puede aportar su sesión a un Relay orquestador. Para lanzar ese equipo, elige «Modo agente», «Orquestador Web» y una sesión Master para el Relay candidato. Esta sección abre directamente la ventana Master; en modo Web también puedes preparar SA sin registrarla como worker.</p>
        <fieldset class="launch-section" style="margin-top:8px;padding:8px 12px">
          <legend class="launch-section-title">Participación en Workspace</legend>
          <label class="launch-check"><input id="launch-master-prepare-sa" type="checkbox"><span>Preparar y verificar SuperAssistant en las cuentas seleccionadas (siempre)</span></label>
          <label class="launch-check"><input id="launch-master-register-worker" type="checkbox"><span>Registrar las cuentas seleccionadas como agentes disponibles para tareas (requiere modo Web)</span></label>
          <p id="launch-master-mode-help" class="launch-help" aria-live="polite"></p>
        </fieldset>
        <div id="launch-masters"></div>
      </div>
      <div id="launch-browser-profile-master-settings" class="launch-section" hidden>
        <div class="launch-section-title">Perfil Maestro de navegador</div>
        <p class="launch-help">Abre un perfil Chrome persistente y separado de tus perfiles personales. Inicia sesión manualmente en Google y, si quieres, en otros sitios. Después elige «Copiar perfil Chrome» para crear Relays aislados desde este perfil; OpenMCP solicitará cerrar esta ventana antes de copiar. No se guardan contraseñas ni se comparte el mismo directorio entre ventanas.</p>
        <p class="launch-help">Iniciar sesión con Google no garantiza acceso, suscripción ni disponibilidad de modelos en cada plataforma. Cada Relay recibe una copia independiente que no se sincroniza de vuelta con el Perfil Maestro.</p>
      </div>
      <div id="launch-local-settings" class="launch-section" hidden>
        <div class="launch-section-title">Instancias locales</div>
        <p class="launch-help">Lanza aplicaciones IA instaladas en tu equipo. Cada app usa su propia sesión y autenticación; el Workspace no almacena credenciales. Si la app ya está abierta, se adjunta sin relanzarla. Al desconectar, la app sigue abierta.</p>
        <label class="launch-field"><span>Aplicación</span><select id="launch-local-platform"></select></label>
        <p id="launch-local-help" class="launch-help"></p>
        <p id="launch-local-model-help" class="launch-help" hidden></p>
        <div id="launch-local-status" class="launch-help"></div>
      </div>
      <section id="launch-adapt-settings" class="launch-section launch-adapt-settings" aria-labelledby="workspace-mcp-connections-title" hidden>
        <h3 id="workspace-mcp-connections-title">Instancias locales, conexiones MCP y conversaciones</h3>
        <p class="settings-description">Estas son operaciones distintas: detectar un proceso no lo conecta al MCP; autorizar un cliente MCP no le da acceso al chat privado del IDE; y vincular una conversación solo está disponible para plataformas compatibles. Este flujo no lanza aplicaciones.</p>
        <div class="context-controls">
          <button type="button" onclick="loadWorkspaceMcpConnections()">Actualizar instancias y conexiones</button>
          <button type="button" onclick="copyWorkspaceMcpEndpoint()">Copiar dirección MCP</button>
        </div>
        <p id="workspace-mcp-status" class="context-summary" role="status" aria-live="polite">Aún no se ha comprobado el endpoint.</p>
        <p id="workspace-mcp-endpoint" class="mcp-endpoint"></p>
        <p id="workspace-mcp-identity" class="settings-note"></p>
        <p id="workspace-mcp-client-status" class="mcp-client-status" role="status" aria-live="polite">Comprueba el estado para ver si el cliente MCP de tu IDE abrió una sesión.</p>
        <fieldset class="mcp-access-permissions">
          <legend>Modo Seguro (solo esta sesión)</legend>
          <label><input id="workspace-mcp-safe-mode" type="checkbox" onchange="setWorkspaceMcpSafeMode(this.checked)"> Permitir que Sentinel gestione conexiones con Gemini</label>
          <p class="settings-note">Al activarlo, las solicitudes locales se revisan con Gemini usando la configuración de Sentinel. Puede conceder los permisos aprobados sin una aprobación manual por solicitud; los tokens vencen en 24 horas y se revocan al desactivar o cerrar OpenMCP. La identidad del cliente sigue siendo declarada, no verificada. El cliente necesita un canal de unión compatible, como el adaptador MCP o la extensión nativa de VS Code.</p>
          <p id="workspace-mcp-safe-mode-status" class="context-summary" role="status" aria-live="polite">Desactivado.</p>
        </fieldset>
        <div id="workspace-mcp-participants" class="mcp-participants"></div>
        <fieldset class="mcp-access-permissions">
          <legend>Procesos locales detectados</legend>
          <p class="settings-note">Detectar un proceso solo confirma que una aplicación compatible está abierta. No demuestra que su agente esté conectado ni da acceso a sus conversaciones. Para VS Code, la acción instala o actualiza la extensión en el perfil predeterminado del CLI <code>code</code> y solicita abrir una ventana nueva; podría no ser el perfil de la ventana detectada. Que el CLI acepte la orden no confirma que la extensión ya se haya unido. La extensión da acceso a herramientas autorizadas de Workspace, no al chat privado de Copilot.</p>
          <div id="workspace-mcp-local-instances" class="mcp-participants"></div>
        </fieldset>
        <fieldset class="mcp-access-permissions">
          <legend>Permisos para nuevas conexiones</legend>
          <p class="settings-note">Estos permisos se usan al crear una invitación. Para cambiar los permisos de un cliente que ya aparece conectado, usa «Editar permisos» en su registro: no hace falta revocarlo ni volver a enlazarlo. Los permisos de interacción autorizan envíos continuos sin confirmación humana por mensaje.</p>
          <label><input type="checkbox" name="workspace-mcp-capability" value="workspace.read" checked> Leer resumen, Canvas y contexto MCP compartido</label>
          <label><input type="checkbox" name="workspace-mcp-capability" value="workspace.collaborate" checked> Leer tareas/chat compartido, recibir o asignar tareas y publicar mensajes</label>
          <label><input type="checkbox" name="workspace-mcp-capability" value="instances.inspect"> Inspeccionar instancias web</label>
          <label><input type="checkbox" name="workspace-mcp-capability" value="instances.interact"> Permitir enviar mensajes a instancias web (pueden activar herramientas MCP conectadas)</label>
          <label><input type="checkbox" name="workspace-mcp-capability" value="conversations.read"> Leer una conversación local seleccionada</label>
          <label><input type="checkbox" name="workspace-mcp-capability" value="conversations.interact"> Permitir enviar mensajes a esa conversación</label>
          <label><input type="checkbox" name="workspace-mcp-capability" value="canvas.write"> Crear y actualizar ideas, tareas, bloqueantes y actas del Canvas</label>
          <label><input type="checkbox" name="workspace-mcp-capability" value="canvas.approve"> Aprobar/rechazar actas del Canvas</label>
        </fieldset>
        <div class="context-controls">
          <button type="button" onclick="createWorkspaceMcpInvite()">Crear invitación de 10 minutos</button>
        </div>
        <p id="workspace-mcp-invite" class="context-summary" role="status" aria-live="polite"></p>
        <div id="workspace-mcp-access-list" class="mcp-participants"></div>
        <fieldset class="mcp-conversation-link">
          <legend>Vincular conversación de Antigravity</legend>
          <p class="settings-note">Solo Antigravity tiene lectura y continuidad verificadas de conversaciones locales. Vincular un chat comparte únicamente la conversación elegida con el participante autorizado; no amplía por sí mismo sus permisos MCP. Para conectar otros clientes, usa la solicitud de unión o una invitación MCP. Modo Seguro permite a Sentinel revisar solicitudes; de lo contrario, requieren aprobación desde Workspace. Las invitaciones manuales siguen disponibles por separado.</p>
          <label for="workspace-mcp-link-participant">Participante autorizado</label>
          <select id="workspace-mcp-link-participant"></select>
          <label for="workspace-mcp-link-instance">Instancia con conversación compatible</label>
          <select id="workspace-mcp-link-instance"></select>
          <label for="workspace-mcp-link-conversation">Conversación existente</label>
          <select id="workspace-mcp-link-conversation"></select>
          <div class="context-controls">
            <button type="button" onclick="linkWorkspaceMcpConversation()">Vincular conversación elegida</button>
            <button type="button" onclick="unlinkWorkspaceMcpConversation()">Desvincular</button>
          </div>
          <p id="workspace-mcp-link-status" class="context-summary" role="status" aria-live="polite"></p>
        </fieldset>
        <details class="mcp-tools-details">
          <summary>Allowlist de herramientas del adaptador MCP IDE</summary>
          <ul id="workspace-mcp-tools"></ul>
        </details>
        <p class="settings-note">La lista es la allowlist del adaptador MCP de VS Code, no una prueba de conexión activa. La extensión nativa solicita aprobación y presencia por HTTP local, y luego ejecuta sus acciones contra este endpoint MCP; el adaptador de <code>.vscode/mcp.json</code> es una alternativa de conexión MCP. Para ambas vías, VS Code debe cargar el cliente correspondiente y el MCP de la aplicación debe estar activo en modo Web.</p>
        <p class="settings-note">La aprobación confirma que el usuario autorizó esos permisos, pero no verifica qué persona o proceso controla el cliente. En solicitudes iniciadas por un agente, el token se entrega directamente al cliente y no se muestra en la interfaz; las invitaciones manuales lo muestran una sola vez al cliente que se empareja. Revocar o desvincular impide nuevas lecturas, pero no puede borrar datos ya recibidos ni cierra aplicaciones externas.</p>
      </section>
      <section id="launch-summary" class="launch-summary" aria-live="polite" aria-atomic="true">
        <h3>Resumen antes de iniciar</h3>
        <div id="launch-summary-details"></div>
      </section>
      <section id="launch-preflight" class="launch-preflight" aria-live="polite" hidden>
        <h3 id="launch-preflight-title">Revisión previa</h3>
        <div id="launch-preflight-body"></div>
      </section>
      <div id="launch-error" class="launch-error" role="status" aria-live="polite"></div>
      <div class="launch-actions">
        <button id="launch-cancel" type="button">Cancelar</button>
        <button id="launch-preflight-button" type="button">Revisar antes de lanzar</button>
        <button id="launch-submit" class="launch-submit" type="button" disabled>Lanzar</button>
      </div>
    </section>
    <aside id="launch-orchestrator-log-popup" class="launch-log-popup" role="dialog" aria-label="Logs del orquestador durante el lanzamiento" hidden>
      <div class="launch-log-popup-header"><strong>Logs del orquestador <span data-orchestrator-launch-count></span></strong><button id="launch-orchestrator-logs-close" type="button" aria-label="Cerrar logs">×</button></div>
      <div class="launch-log-popup-content">
        <div class="orchestrator-launch-log-status" data-orchestrator-launch-status role="status">Cargando resultados de coordinación...</div>
        <button type="button" onclick="loadOrchestratorLaunchLogs()">Actualizar logs</button>
        <div class="orchestrator-launch-log-group">Lanzamientos</div><div data-orchestrator-launch-operations></div>
        <div class="orchestrator-launch-log-group">Eventos de preparación recuperados</div><div data-orchestrator-launch-events></div>
      </div>
    </aside>`
  document.body.appendChild(overlay)

  const byId = id => overlay.querySelector('#' + id)
  byId('launch-orchestrator-logs').addEventListener('click', () => {
    const popup=byId('launch-orchestrator-log-popup')
    popup.hidden=!popup.hidden
    byId('launch-orchestrator-logs').setAttribute('aria-expanded',String(!popup.hidden))
    if(!popup.hidden&&typeof window.loadOrchestratorLaunchLogs==='function')void window.loadOrchestratorLaunchLogs()
  })
  byId('launch-orchestrator-logs-close').addEventListener('click',()=>{
    byId('launch-orchestrator-log-popup').hidden=true
    byId('launch-orchestrator-logs').setAttribute('aria-expanded','false')
  })
  byId('launch-orchestrator-logs').hidden = initialOptions.coordinatorOnly !== true
  if (initialOptions.coordinatorOnly === true) {
    byId('launch-title').textContent = 'Iniciar coordinador'
    byId('launch-target-field').hidden = true
    overlay.querySelector('.launch-panel > .launch-help').textContent =
      'Elige cómo quieres iniciar el coordinador: como Relay Web dedicado, cerebro API o aplicación local compatible. ' +
      'Actualmente la opción local está verificada con Antigravity; selecciona un chat y comprueba el modelo. ' +
      'Este flujo inicia solo el coordinador; puedes añadir agentes de trabajo después.'
  }
  const target = byId('launch-target')
  if (['adapt', 'chrome-profile', 'master', 'local', 'relay'].includes(initialOptions.target)) {
    target.value = initialOptions.target
  }
  if (initialOptions.role === 'error-resolver' || initialOptions.errorContext) {
    const banner = document.createElement('section')
    banner.id = 'launch-error-context-banner'
    banner.className = 'launch-section'
    banner.style.cssText = 'border-color:#d29922;background:#1c160c;margin-bottom:12px'
    const roleField = document.createElement('label')
    roleField.className = 'launch-field'
    const roleLabel = document.createElement('span')
    roleLabel.textContent = 'Rol asignado al iniciar'
    const roleSelect = document.createElement('select')
    roleSelect.id = 'launch-instance-role'
    for (const [val, txt] of [
      ['error-resolver', '🛠 Instancia encargada de errores (por defecto)'],
      ['worker', 'Agente general del Workspace'],
      ['qa-verifier', 'Verificador QA y regresión'],
    ]) {
      const opt = document.createElement('option')
      opt.value = val
      opt.textContent = txt
      roleSelect.appendChild(opt)
    }
    roleSelect.value = initialOptions.role || 'error-resolver'
    roleField.append(roleLabel, roleSelect)
    const info = document.createElement('p')
    info.className = 'launch-help'
    info.style.margin = '4px 0 0'
    info.textContent = initialOptions.errorContext?.title
      ? `Incidencia vinculada: ${initialOptions.errorContext.title}. Puedes lanzar cualquier tipo de instancia (Relay Web, Master o Local) para atenderla.`
      : 'Lanzamiento preconfigurado con el rol «Instancia encargada de errores» por defecto.'
    banner.append(roleField, info)
    if (initialOptions.errorContext?.prompt) {
      const copyPromptBtn = document.createElement('button')
      copyPromptBtn.type = 'button'
      copyPromptBtn.style.cssText = 'margin-top:8px;padding:5px 10px;border:1px solid #d29922;border-radius:6px;background:#2d2110;color:#ffe0a0;cursor:pointer;font-size:11px'
      copyPromptBtn.textContent = '✎ Dejar diagnóstico preparado en Conversación'
      copyPromptBtn.addEventListener('click', () => {
        const promptInput = document.getElementById('prompt')
        if (promptInput) {
          promptInput.value = initialOptions.errorContext.prompt
          promptInput.dispatchEvent(new Event('input', { bubbles: true }))
          copyPromptBtn.textContent = '✓ Diagnóstico preparado en el cuadro de conversación'
        }
      })
      banner.appendChild(copyPromptBtn)
    }
    byId('launch-target-field').before(banner)
  }
  const platform = byId('launch-platform')
  const purpose = byId('launch-purpose')
  const coordinator = byId('launch-coordinator')
  const apiModel = byId('launch-api-model')
  const localCoordinatorInstance = byId('launch-local-coordinator-instance')
  const localCoordinatorConversation = byId('launch-local-coordinator-conversation')
  const localCoordinatorStatus = byId('launch-local-coordinator-status')
  const count = byId('launch-count')
  const coordinatorCountInput = byId('launch-coordinator-count')
  const profiles = byId('launch-profiles')
  const coordinatorProfile = byId('launch-coordinator-session')
  const masters = byId('launch-masters')
  const error = byId('launch-error')
  const submit = byId('launch-submit')
  const summaryDetails = byId('launch-summary-details')
  let options = { platforms: [], masterSessions: [], chromeProfiles: [], localPlatforms: [], localInstances: [], agents: [], apiOrchestratorModels: [], mcpExecutionMode: 'api' }
  let plans = []
  let saExtensionVersions = []
  let saExtensionVersionsState = 'loading'
  let extensionVersionErrorText = ''
  const extensionVersionNotes = new Map()
  let coordinatorPlans = [{
    mode: target.value === 'chrome-profile' ? 'chrome-profile' : 'clean',
    sourceId: '',
    chromeProfileDirectory: '',
  }]
  let submitting = true
  let requestInProgress = false
  let optionsReady = false
  let masterSessionsReady = false
  let closed = false
  let refreshTimer
  let latestOperations = []
  const masterLaunchesAwaitingStatusRefresh = new Set()
  let missingPendingLaunch = false
  let localCoordinatorConversations = []
  let verifiedLocalCoordinator
  let localConversationRequest = 0
  let requestedLocalCoordinatorLaunchId
  let countCustomized = initialOptions.coordinatorOnly === true || target.value === 'chrome-profile'
  if (target.value === 'chrome-profile') {
    purpose.value = 'user'
    count.value = '1'
  }
  if (initialOptions.coordinatorOnly === true) {
    purpose.value = 'agent'
    coordinator.value = 'web'
    count.value = '0'
  }
  const pendingKey = 'workspace.pending-launch.v1'
  const tracking = document.createElement('section')
  tracking.className = 'launch-section'
  tracking.hidden = true
  const trackingText = document.createElement('div')
  trackingText.className = 'launch-history-summary'
  trackingText.setAttribute('role', 'status')
  trackingText.setAttribute('aria-live', 'polite')
  trackingText.textContent = 'Consultando lanzamientos anteriores...'
  const blockingText = document.createElement('div')
  blockingText.style.cssText = 'margin-top:6px;color:#f0d58c;font-size:12px'
  blockingText.setAttribute('role', 'status')
  blockingText.setAttribute('aria-live', 'polite')
  const recover = document.createElement('button')
  recover.type = 'button'
  recover.textContent = 'Consultar estado'
  recover.hidden = true
  const reconcile = document.createElement('button')
  reconcile.type = 'button'
  reconcile.textContent = 'Revisé los resultados; liberar el bloqueo'
  reconcile.hidden = true
  tracking.append(trackingText, blockingText, recover, reconcile)
  error.before(tracking)
  byId('launch-cancel').textContent = 'Cerrar'

  function scopedPendingKey(scope) {
    const masterSources = scope.target === 'master'
      ? ':' + encodeURIComponent(JSON.stringify([...(scope.masterSessionSourceIds || [])].sort()))
      : ''
    return `${pendingKey}:${scope.target}:${scope.platformId || '*'}${masterSources}`
  }

  function parsePendingLaunch(raw) {
    const saved = JSON.parse(raw)
    if (!saved || typeof saved.id !== 'string' || !saved.payload) {
      throw new Error('La solicitud local pendiente no se puede interpretar. Revisa el historial antes de lanzar otra.')
    }
    return saved
  }

  function pendingLaunch(scope = selectedLaunchScope()) {
    const key = scopedPendingKey(scope)
    let raw = localStorage.getItem(key)
    if (raw) return parsePendingLaunch(raw)
    if (scope.target === 'master') {
      const legacyMasterKey = `${pendingKey}:master:master`
      const candidateKeys = [legacyMasterKey]
      for (let index = 0; index < localStorage.length; index++) {
        const candidateKey = localStorage.key(index)
        if (candidateKey?.startsWith(`${legacyMasterKey}:`)) candidateKeys.push(candidateKey)
      }
      const matches = []
      for (const candidateKey of candidateKeys) {
        const candidateRaw = localStorage.getItem(candidateKey)
        if (!candidateRaw) continue
        const candidate = parsePendingLaunch(candidateRaw)
        const candidateScope = launchScopeForPayload(candidate.payload)
        if (sameLaunchScope(candidateScope, scope)) {
          matches.push({ key: candidateKey, raw: candidateRaw, saved: candidate, scope: candidateScope })
        }
      }
      if (matches.length > 1) {
        throw new Error('Hay varias solicitudes Master pendientes que coinciden con las cuentas seleccionadas. Consulta su estado antes de continuar.')
      }
      if (matches.length === 1) {
        const [match] = matches
        const migratedKey = scopedPendingKey(match.scope)
        if (match.key !== migratedKey) {
          localStorage.setItem(migratedKey, match.raw)
          localStorage.removeItem(match.key)
        }
        return match.saved
      }
    }
    if (!raw) {
      const legacyRaw = localStorage.getItem(pendingKey)
      if (legacyRaw) {
        const legacy = parsePendingLaunch(legacyRaw)
        const legacyScope = launchScopeForPayload(legacy.payload)
        if (!sameLaunchScope(legacyScope, scope)) return null
        localStorage.setItem(scopedPendingKey(legacyScope), legacyRaw)
        localStorage.removeItem(pendingKey)
        raw = legacyRaw
      }
    }
    if (!raw) return null
    return parsePendingLaunch(raw)
  }

  function applyDefaultInstanceCount() {
    if (countCustomized) return
    const defaultTotal = 2
    const reservedCoordinators = launchesWebCoordinator()
      ? Math.max(1, Number(coordinatorCountInput.value) || 1)
      : launchesLocalCoordinator()
        ? 1
        : 0
    count.value = String(Math.max(0, defaultTotal - reservedCoordinators))
  }

  function selectedLaunchScope() {
    const selectedTarget = byId('launch-target').value
    const targetId = selectedTarget === 'chrome-profile' ? 'relay' : selectedTarget
    if (targetId === 'profile-master') {
      return { target: targetId, platformId: 'google-profile-master' }
    }
    if (targetId === 'local') {
      return { target: targetId, platformId: byId('launch-local-platform').value }
    }
    if (targetId === 'master') {
      return {
        target: targetId,
        platformId: 'master',
        masterSessionSourceIds: [...masters.querySelectorAll('input:checked')].map(input => input.value),
      }
    }
    return { target: 'relay', platformId: byId('launch-platform').value }
  }

  function launchScopeForPayload(payload) {
    const targetId = payload?.target || 'relay'
    if (targetId === 'master') {
      return {
        target: 'master',
        platformId: 'master',
        ...(Array.isArray(payload.masterSessionSourceIds)
          ? { masterSessionSourceIds: payload.masterSessionSourceIds }
          : {}),
      }
    }
    return { target: targetId, platformId: payload?.platformId || '' }
  }

  function sameLaunchScope(left, right) {
    const leftTarget = left.target || 'relay'
    if (leftTarget !== right.target) return false
    if (right.target === 'master') {
      const leftSources = left.masterSessionSourceIds
      const rightSources = right.masterSessionSourceIds
      if (!leftSources || !rightSources) return true
      return leftSources.some(sourceId => rightSources.includes(sourceId))
    }
    return !left.platformId || !right.platformId || left.platformId === right.platformId
  }

  function hasUnresolvedLaunch(scope, operations = latestOperations) {
    return getUnresolvedLaunches(scope, operations).length > 0
  }

  function getUnresolvedLaunches(scope, operations = latestOperations) {
    return operations.filter(operation =>
      ['running', 'unknown'].includes(operation.status) &&
      sameLaunchScope(operation, scope),
    )
  }

  function renderLaunchHistory(operations, missing) {
    const scope = selectedLaunchScope()
    const scoped = operations.filter(operation =>
      sameLaunchScope(operation, scope),
    )
    const unresolved = scoped.filter(operation => operation.status === 'unknown')
    reconcile.hidden = unresolved.length === 0
    reconcile.dataset.operationIds = JSON.stringify(unresolved.map(operation => operation.id))
    reconcile.textContent = `Revisé los resultados; liberar bloqueo (${unresolved.length})`
    const active = scoped.filter(operation => operation.status === 'running')
    tracking.hidden = !missing && unresolved.length === 0 && active.length === 0
    recover.hidden = !missing
    trackingText.textContent = missing
      ? 'Existe una solicitud local pendiente de confirmar.'
      : unresolved.length > 0
        ? `${unresolved.length} resultado(s) sin confirmar para este destino.`
        : active.length > 0
          ? `${active.length} lanzamiento(s) siguen en curso.`
          : ''
    blockingText.textContent = missing
      ? 'Recuperarla reutiliza el mismo identificador; no crea una solicitud nueva.'
      : unresolved.length > 0
        ? 'Consulta los Logs del orquestador y revisa las instancias afectadas. Liberar el bloqueo no confirma ni reenvía prompts.'
        : active.length > 0
          ? 'Espera a que termine antes de iniciar otro lanzamiento para este destino.'
          : ''
  }

  async function reconcileUnknownLaunch() {
    let operationIds
    try {
      operationIds = JSON.parse(reconcile.dataset.operationIds || '[]')
    } catch (cause) {
      error.textContent = 'No se pudieron identificar los resultados inciertos: ' + String(cause)
      return
    }
    if (!Array.isArray(operationIds) || operationIds.length === 0 || !window.confirm(
      `Confirma que revisaste las instancias asociadas a ${operationIds.length} resultado(s) sin confirmar. Esto solo libera el bloqueo y no reenvía ni confirma los prompts anteriores.`,
    )) return
    reconcile.disabled = true
    try {
      for (const operationId of operationIds) {
        const response = await fetch('/api/launch-operations/reconcile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operationId, inspected: true }),
          signal: AbortSignal.timeout(5000),
        })
        const result = await response.json()
        if (!response.ok) throw new Error(result.error || `No se pudo reconciliar ${operationId}.`)
      }
      await refreshLaunches()
    } catch (cause) {
      error.textContent = 'No se pudo reconciliar el resultado: ' + String(cause)
    } finally {
      reconcile.disabled = false
    }
  }

  async function sendStoredLaunch(saved) {
    const response = await fetch('/api/launch?async=1', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...saved.payload, requestId: saved.id }),
      signal: AbortSignal.timeout(15000),
    })
    const result = await response.json()
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500) {
        const current = pendingLaunch(launchScopeForPayload(saved.payload))
        if (current?.id === saved.id) {
          localStorage.removeItem(scopedPendingKey(launchScopeForPayload(saved.payload)))
        }
      }
      throw new Error(result.error || `No se pudo confirmar la solicitud (HTTP ${response.status}).`)
    }
  }

  async function refreshLaunches(recoverMissing = false) {
    if (closed) return
    clearTimeout(refreshTimer)
    recover.disabled = true
    try {
      const response = await fetch('/api/launch-operations', {
        cache: 'no-store', signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) throw new Error(`No se pudo consultar el historial (HTTP ${response.status}).`)
      const result = await response.json()
      if (!Array.isArray(result.operations)) throw new Error('El servidor no devolvio un historial valido.')
      const operations = result.operations
      const completedMasterLaunches = operations.filter(operation =>
        masterLaunchesAwaitingStatusRefresh.has(operation.id) &&
        !['running', 'unknown'].includes(operation.status),
      )
      const previousOperationStates = latestOperations.map(operation =>
        `${operation.id}:${operation.status}`,
      ).join('|')
      const operationStates = operations.map(operation =>
        `${operation.id}:${operation.status}`,
      ).join('|')
      error.textContent = ''
      latestOperations = operations
      if (completedMasterLaunches.length > 0) {
        for (const operation of completedMasterLaunches) {
          masterLaunchesAwaitingStatusRefresh.delete(operation.id)
        }
        try {
          await refreshMasterSessionStatuses()
        } catch (caught) {
          error.textContent = 'La apertura Master terminó, pero no se pudo actualizar su estado: ' +
            (caught instanceof Error ? caught.message : String(caught))
        }
      }
      for (const operation of operations) {
        const operationScope = launchScopeForPayload(operation)
        const savedOperation = pendingLaunch(operationScope)
        if (savedOperation?.id === operation.id) {
          localStorage.removeItem(scopedPendingKey(operationScope))
        }
      }
      if (requestedLocalCoordinatorLaunchId) {
        const localLaunch = operations.find(operation => operation.id === requestedLocalCoordinatorLaunchId)
        if (localLaunch?.status === 'succeeded') {
          requestedLocalCoordinatorLaunchId = undefined
          await refreshLocalCoordinatorInstances()
          localCoordinatorStatus.textContent = 'Antigravity está lista. Chat nuevo dedicado seleccionado; verifica el modelo o elige otro chat.'
        } else if (localLaunch?.status === 'failed' || localLaunch?.status === 'unknown') {
          requestedLocalCoordinatorLaunchId = undefined
          await refreshLocalCoordinatorInstances()
          const detected = options.localInstances.some(instance =>
            instance.platformId === 'antigravity' && instance.status === 'ready',
          )
          localCoordinatorStatus.textContent = detected
            ? `Antigravity está abierta y fue reconocida. El lanzamiento quedó como ${localLaunch.status}; revisa el historial antes de repetirlo. Chat nuevo dedicado seleccionado; verifica el modelo o elige otro chat.`
            : `No se confirmó el inicio de Antigravity (${localLaunch.status}): ${localLaunch.error || 'sin detalle'}`
        }
      }
      const saved = pendingLaunch(selectedLaunchScope())
      const known = saved && operations.find(operation => operation.id === saved.id)
      const selectedScope = selectedLaunchScope()
      const missing = saved && !known && sameLaunchScope(launchScopeForPayload(saved.payload), selectedScope)
      missingPendingLaunch = Boolean(missing)
      if (missing && recoverMissing) {
        await sendStoredLaunch(saved)
        return await refreshLaunches(false)
      }
      submitting = Boolean(missing || hasUnresolvedLaunch(selectedScope, operations))
      renderLaunchHistory(operations, missing)
      if (previousOperationStates !== operationStates) {
        window.dispatchEvent(new Event('workspace-launch-history-updated'))
      }
      recover.textContent = missing ? 'Recuperar solicitud pendiente' : 'Consultar estado'
      submit.textContent = submitting ? 'Lanzamiento pendiente' : launchButtonLabel()
      renderLaunchButton()
      if (operations.some(operation =>
        operation.status === 'running' &&
          (masterLaunchesAwaitingStatusRefresh.has(operation.id) ||
            sameLaunchScope(operation, selectedScope)),
      ) || missing) {
        refreshTimer = setTimeout(() => { void refreshLaunches() }, 2000)
      }
    } catch (caught) {
      submitting = true
      submit.disabled = true
      tracking.hidden = false
      trackingText.textContent = 'No se pudo consultar el estado. El lanzamiento pudo haberse procesado; no lo repitas. Se volverá a consultar automáticamente.'
      error.textContent = caught instanceof Error ? caught.message : String(caught)
      if (!closed) refreshTimer = setTimeout(() => { void refreshLaunches() }, 2000)
    } finally {
      recover.disabled = false
    }
  }
  function selectLaunchTarget(nextTarget) {
    const previousTarget = target.value
    target.value = nextTarget
    if (previousTarget !== 'chrome-profile' && nextTarget === 'chrome-profile') {
      plans = plans.map(() => ({
        mode: 'chrome-profile',
        sourceId: '',
        chromeProfileDirectory: '',
      }))
      coordinatorPlans = coordinatorPlans.map(() => ({
        mode: 'chrome-profile',
        sourceId: '',
        chromeProfileDirectory: '',
      }))
    } else if (previousTarget === 'chrome-profile' && nextTarget !== 'chrome-profile') {
      plans = plans.map(plan => plan.mode === 'chrome-profile'
        ? { mode: 'clean', sourceId: '', chromeProfileDirectory: '' }
        : plan)
      coordinatorPlans = coordinatorPlans.map(plan => plan.mode === 'chrome-profile'
        ? { mode: 'clean', sourceId: '', chromeProfileDirectory: '' }
        : plan)
    }
    if (nextTarget === 'chrome-profile') {
      purpose.value = 'user'
      coordinator.value = 'web'
      countCustomized = true
      count.value = '1'
      enforceMinimumCount()
    }
    if (optionsReady) renderProfiles()
    renderLaunchHistory(latestOperations, missingPendingLaunch)
    renderTarget()
    renderLaunchButton()
    if (nextTarget === 'adapt') {
      if (typeof window.loadWorkspaceMcpConnections === 'function') {
        void window.loadWorkspaceMcpConnections()
      }
    } else {
      void refreshLaunches()
      if (nextTarget === 'chrome-profile') {
        void refreshChromeProfiles().catch(caught => {
          error.textContent = caught instanceof Error ? caught.message : String(caught)
        })
      }
    }
  }

  target.addEventListener('change', () => {
    selectLaunchTarget(target.value)
  })
  byId('launch-mode-choices').querySelectorAll('[data-launch-target]').forEach(button => {
    button.addEventListener('click', () => selectLaunchTarget(button.dataset.launchTarget))
  })
  byId('launch-platform').addEventListener('change', () => {
    renderLaunchHistory(latestOperations, missingPendingLaunch)
    void refreshLaunches()
  })
  byId('launch-local-platform').addEventListener('change', () => {
    renderLaunchHistory(latestOperations, missingPendingLaunch)
    void refreshLaunches()
  })
  recover.addEventListener('click', () => { void refreshLaunches(true) })
  reconcile.addEventListener('click', () => { void reconcileUnknownLaunch() })
  void refreshLaunches()

  let onKey
  const close = () => {
    closed = true
    clearTimeout(refreshTimer)
    document.removeEventListener('keydown', onKey)
    overlay.remove()
  }
  byId('launch-cancel').addEventListener('click', close)
  overlay.addEventListener('click', event => { if (event.target === overlay) close() })
  onKey = event => {
    if (event.key === 'Escape' && document.body.contains(overlay)) {
      close()
    }
  }
  document.addEventListener('keydown', onKey)

  const supportsMaster = platformId => platformId === 'chatgpt' || platformId === 'claude' || platformId === 'arena'
  const coordinatesTasks = () => purpose.value === 'agent'
  const launchesWebCoordinator = () => purpose.value === 'agent' && coordinator.value === 'web'
  const launchesLocalCoordinator = () => purpose.value === 'agent' && coordinator.value === 'local'
  const requestedCoordinatorCount = () => launchesWebCoordinator()
    ? Number(coordinatorCountInput.value)
    : 0
  const maximumWorkerCount = () => 20 - requestedCoordinatorCount()
  const minimumWorkerCount = () => purpose.value === 'user' ? 1 : 0
  const matchingSources = () => options.masterSessions.filter(source =>
    source.platformId === platform.value,
  )
  const matchingChromeProfiles = () => options.chromeProfiles

  function selectedPlatformName(targetId, platformId) {
    const list = targetId === 'local' ? options.localPlatforms : options.platforms
    return list.find(item => item.id === platformId)?.name || platformId || 'sin seleccionar'
  }

  function selectedSessionSummary(sessionPlans, labels) {
    const counts = new Map()
    for (const [index, plan] of sessionPlans.entries()) {
      const mode = plan.mode === 'authenticated'
        ? `cuenta Master${plan.sourceId
          ? ` ${options.masterSessions.find(source => source.id === plan.sourceId)?.name || ''}`.trim()
          : ' sin seleccionar'}`
        : plan.mode === 'chrome-profile'
          ? `copia aislada de Chrome${plan.chromeProfileDirectory
            ? ` ${options.chromeProfiles.find(profile => profile.id === plan.chromeProfileDirectory)?.name || ''}`.trim()
            : ' sin seleccionar'}`
          : 'perfil limpio'
      const label = labels[index] || 'instancia'
      const key = `${mode} (${label})`
      counts.set(key, (counts.get(key) || 0) + 1)
    }
    return [...counts.entries()].map(([label, amount]) => `${amount} × ${label}`).join('; ')
  }

  function renderLaunchSummary() {
    const details = []
    if (target.value === 'profile-master') {
      details.push({ lead: 'Se abrirá: ', text: 'un Perfil Maestro de navegador persistente y aislado.' })
      details.push('Inicia sesión manualmente en Google una vez; luego puedes usar «Copiar perfil Chrome» para crear sesiones Relay separadas.')
      details.push('Las copias no se sincronizan y Google no garantiza acceso o suscripción a otros proveedores.')
    } else if (target.value === 'local') {
      const localPlatform = byId('launch-local-platform')
      const appName = selectedPlatformName('local', localPlatform.value)
      details.push({ lead: 'Se iniciará: ', text: `${appName}.` })
      details.push('La aplicación se registrará como participante local del Workspace; no se abrirá un Relay web ni un orquestador dedicado.')
      if (localPlatform.value === 'antigravity') {
        details.push('El lanzamiento no cambia el modelo. Si Antigravity es el coordinador, la tarjeta Orquestador permite consultar y seleccionar los modelos disponibles sin enviar texto; en otras instancias, el modelo se elige en el selector de Antigravity.')
      }
    } else if (target.value === 'master') {
      const selected = [...masters.querySelectorAll('input:checked')]
      const registerWorkers = byId('launch-master-register-worker').checked
      const prepareSa = true
      details.push({ lead: 'Se abrirán: ', text: `${selected.length} cuenta(s) Master.` })
      details.push(registerWorkers
        ? 'Las cuentas seleccionadas también se registrarán como agentes disponibles en el Workspace.'
        : 'Las cuentas se abrirán, pero no se registrarán como agentes del Workspace.')
      details.push('Para coordinar con una cuenta Master compatible, inicia un Relay orquestador Web con esa cuenta como sesión autenticada.')
      details.push(prepareSa
        ? 'Se preparará y verificará SuperAssistant; requiere modo Web.'
        : 'SuperAssistant no se preparará en esta apertura.')
    } else {
      const platformName = selectedPlatformName('relay', platform.value)
      const userMode = purpose.value === 'user'
      const workerCount = Math.max(0, Number(count.value) || 0)
      if (userMode) {
        details.push({ lead: 'Se abrirán: ', text: `${workerCount} ventana(s) Relay de ${platformName} para conversación manual.` })
        details.push('Estas ventanas no recibirán tareas coordinadas desde el Workspace.')
      } else if (launchesWebCoordinator()) {
        const coordinatorCount = Math.max(0, Number(coordinatorCountInput.value) || 0)
        details.push({ lead: 'Se abrirán: ', text: `${coordinatorCount} ventana(s) candidatas a orquestador Web y ${workerCount} agente(s) de trabajo de ${platformName} (${coordinatorCount + workerCount} en total).` })
        details.push(workerCount === 0
          ? 'Solo se abrirá el orquestador Web. El Pool Workspace conversará directamente con él; añade workers cuando quieras delegar tareas.'
          : 'Un orquestador Web coordinará cada tarea; los candidatos adicionales no ejecutan tareas como agentes de trabajo.')
      } else if (launchesLocalCoordinator()) {
        const localInstance = options.localInstances.find(instance => instance.id === localCoordinatorInstance.value)
        const conversation = localCoordinatorConversations.find(item => item.id === localCoordinatorConversation.value)
        details.push(workerCount === 0
          ? { lead: 'No se abrirán ventanas Relay. ', text: 'La aplicación local responderá directamente desde el chat verificado.' }
          : { lead: 'Se abrirán: ', text: `${workerCount} agente(s) Relay de ${platformName}; la aplicación local los coordinará.` })
        details.push(`Orquestador local: ${localInstance?.platformName || 'aplicación no identificada'} · ${conversation?.title || 'sin chat seleccionado'}${verifiedLocalCoordinator?.model ? ` · ${verifiedLocalCoordinator.model}` : ''}.`)
        details.push('La instancia local debe seguir abierta y el modelo se vuelve a comprobar antes de cada envío.')
      } else {
        const selectedModel = options.apiOrchestratorModels.find(model => model.id === apiModel.value)
        details.push(workerCount === 0
          ? { lead: 'No se abrirán ventanas Relay. ', text: `El cerebro API ${selectedModel?.label || apiModel.value} conversará directamente desde Pool Workspace.` }
          : { lead: 'Se abrirán: ', text: `${workerCount} agente(s) de trabajo Relay de ${platformName}.` })
        if (workerCount > 0) {
          details.push(`El orquestador API usará ${selectedModel?.label || apiModel.value}, sin abrir una ventana propia.`)
        }
        details.push('La disponibilidad y cuota dependen del proyecto Google API; no se garantiza acceso gratuito.')
      }
      const sessionPlans = launchesWebCoordinator()
        ? [...coordinatorPlans, ...plans]
        : plans
      const labels = launchesWebCoordinator()
        ? [...coordinatorPlans.map((_, index) => `orquestador candidato ${index + 1}`),
          ...plans.map((_, index) => `${userMode ? 'ventana manual' : 'agente de trabajo'} ${index + 1}`)]
        : plans.map((_, index) => `${userMode ? 'ventana manual' : 'agente de trabajo'} ${index + 1}`)
      details.push({ lead: 'Sesiones previstas: ', text: selectedSessionSummary(sessionPlans, labels) || 'selecciona cantidad y sesiones.' })
      details.push('Una ventana Relay solo se considera lista después de completar la preparación y verificación de SuperAssistant.')
    }
    summaryDetails.replaceChildren()
    for (const item of details) {
      const paragraph = document.createElement('p')
      const lead = document.createElement('strong')
      lead.textContent = item.lead || ''
      paragraph.append(lead, document.createTextNode(item.text || item))
      summaryDetails.appendChild(paragraph)
    }
  }

  function launchButtonLabel() {
    if (target.value === 'adapt') return 'Adaptar instancia'
    if (target.value === 'profile-master') return 'Abrir Perfil Maestro de navegador'
    if (target.value === 'local') {
      const select = byId('launch-local-platform')
      return select?.value ? `Iniciar ${select.selectedOptions[0]?.textContent || 'aplicación'}` : 'Selecciona una aplicación'
    }
    if (target.value === 'master') {
      return byId('launch-master-register-worker').checked
        ? 'Abrir cuentas y registrarlas'
        : 'Abrir cuentas Master'
    }
    if (purpose.value === 'user') {
      return target.value === 'chrome-profile'
        ? 'Lanzar Relay desde copia Chrome'
        : 'Abrir ventanas manuales'
    }
    if (launchesWebCoordinator()) {
      return Number(count.value) === 0
        ? 'Iniciar solo orquestador Web'
        : 'Iniciar orquestador Web y agentes de trabajo'
    }
    if (launchesLocalCoordinator()) {
      return Number(count.value) === 0
        ? 'Usar orquestador local'
        : 'Iniciar agentes para orquestador local'
    }
    return Number(count.value) === 0
      ? 'Preparar solo orquestador API'
      : 'Iniciar agentes de trabajo con orquestador API'
  }

  function renderLaunchButton() {
    if (target.value === 'adapt') {
      submit.hidden = true
      submit.disabled = true
      return
    }
    submit.hidden = false
    const unresolved = getUnresolvedLaunches(selectedLaunchScope())
    const hasUnknownOutcome = unresolved.some(operation => operation.status === 'unknown')
    submit.textContent = submitting
      ? hasUnknownOutcome ? 'Bloqueado · revisar resultado' : 'Lanzamiento en curso'
      : launchButtonLabel()
    submit.title = submitting
      ? hasUnknownOutcome
        ? 'Revisa y libera los resultados sin confirmar indicados arriba antes de lanzar.'
        : 'Espera a que finalice el lanzamiento actual.'
      : ''
    const workerCount = Number(count.value)
    const coordinatorCount = Number(coordinatorCountInput.value)
    const validRelayCount = Number.isInteger(workerCount) &&
      workerCount >= minimumWorkerCount() && workerCount <= maximumWorkerCount() &&
      (!launchesWebCoordinator() ||
        (Number.isInteger(coordinatorCount) && coordinatorCount >= 1 && coordinatorCount <= 19))
    const validApiModel = purpose.value !== 'agent' || coordinator.value !== 'api' ||
      options.apiOrchestratorModels.some(model => model.id === apiModel.value)
    const validLocalCoordinator = !launchesLocalCoordinator() ||
      (verifiedLocalCoordinator?.instanceId === localCoordinatorInstance.value &&
        verifiedLocalCoordinator.conversationId === localCoordinatorConversation.value)
    const validTarget = target.value === 'profile-master'
      ? true
      : target.value === 'local'
      ? Boolean(byId('launch-local-platform').value)
      : target.value === 'master'
        ? Boolean(masters.querySelector('input:checked'))
        : validRelayCount && validApiModel && validLocalCoordinator
    const targetOptionsReady = target.value === 'master' ? masterSessionsReady : optionsReady
    submit.disabled = !targetOptionsReady || submitting || hasUnknownOutcome || !validTarget ||
      (target.value !== 'profile-master' && hasExistingWebCoordinator())
  }

  function hasExistingWebCoordinator() {
    return launchesWebCoordinator() && options.agents.some(agent =>
      agent.inWebRelayPool === true &&
      (agent.role === 'primary' || /^orchestrator-\d+$/.test(agent.role || '')) &&
      agent.cdpAlive !== false &&
      agent.status !== 'stopped' && agent.status !== 'error' && agent.status !== 'lost',
    )
  }

  function renderSessionProfile(container, plan, label) {
    const row = document.createElement('div')
    row.className = 'launch-profile'
    const name = document.createElement('div')
    name.className = 'launch-profile-name'
    name.textContent = label
    const mode = document.createElement('select')
    mode.setAttribute('aria-label', `Sesión de ${label.toLocaleLowerCase()}`)
    const guest = document.createElement('option')
    guest.value = 'clean'
    guest.textContent = 'Perfil Relay aislado (sin cuenta ni cookies)'
    mode.appendChild(guest)
    if (supportsMaster(platform.value)) {
      const authenticated = document.createElement('option')
      authenticated.value = 'authenticated'
      authenticated.textContent = 'Cuenta autenticada'
      mode.appendChild(authenticated)
    }
    if (matchingChromeProfiles().length) {
      const chromeProfile = document.createElement('option')
      chromeProfile.value = 'chrome-profile'
      chromeProfile.textContent = 'Copiar perfil Chrome (sesiones web, incluido Google)'
      mode.appendChild(chromeProfile)
    }
    mode.value = plan.mode
    mode.addEventListener('change', () => {
      plan.mode = mode.value
      if (mode.value !== 'authenticated') plan.sourceId = ''
      if (mode.value !== 'chrome-profile') plan.chromeProfileDirectory = ''
      renderProfiles()
    })
    if (target.value === 'chrome-profile') {
      const sessionLabel = document.createElement('span')
      sessionLabel.className = 'launch-profile-name'
      sessionLabel.textContent = 'Sesión: copia de Chrome'
      row.append(name, sessionLabel)
    } else {
      row.append(name, mode)
    }
    if (plan.mode === 'authenticated' && supportsMaster(platform.value)) {
      const source = document.createElement('select')
      source.setAttribute('aria-label', `Master Session de ${label.toLocaleLowerCase()}`)
      const placeholder = document.createElement('option')
      placeholder.value = ''
      placeholder.textContent = matchingSources().length
        ? 'Selecciona una Master Session'
        : `Sin sesiones ${platform.value} registradas`
      source.appendChild(placeholder)
      for (const item of matchingSources()) {
        const option = document.createElement('option')
        option.value = item.id
        option.textContent = `${item.name} (${item.id})${item.active ? (item.authenticated ? ' · activa' : ' · requiere inicio de sesión') : ' · se abrirá al lanzar'}`
        source.appendChild(option)
      }
      source.value = plan.sourceId
      source.addEventListener('change', () => { plan.sourceId = source.value })
      row.appendChild(source)
    } else if (plan.mode === 'chrome-profile' && matchingChromeProfiles().length) {
      const source = document.createElement('select')
      source.setAttribute('aria-label', `Perfil local de Chrome de ${label.toLocaleLowerCase()}`)
      const placeholder = document.createElement('option')
      placeholder.value = ''
      placeholder.textContent = 'Selecciona un perfil de Chrome'
      source.appendChild(placeholder)
      for (const item of matchingChromeProfiles()) {
        const option = document.createElement('option')
        option.value = item.id
        option.textContent = `${item.name} (${item.id})`
        source.appendChild(option)
      }
      source.value = plan.chromeProfileDirectory
      source.addEventListener('change', () => { plan.chromeProfileDirectory = source.value })
      row.appendChild(source)
    } else {
      const note = document.createElement('span')
      note.className = 'launch-help'
      note.textContent = plan.mode === 'chrome-profile'
        ? 'No se detectó un perfil Chrome disponible para copiar.'
        : supportsMaster(platform.value)
          ? 'Usa perfil aislado sin cookies Master.'
          : 'Esta plataforma usa un perfil limpio.'
      row.appendChild(note)
    }
    container.appendChild(row)
  }

  function renderProfiles() {
    const nextCount = Number(count.value)
    const max = maximumWorkerCount()
    count.min = String(minimumWorkerCount())
    count.max = String(max)
    byId('launch-count-label').textContent = purpose.value === 'user'
      ? 'Cantidad de ventanas manuales'
      : 'Cantidad de agentes de trabajo'
    byId('launch-profiles-title').textContent = purpose.value === 'user'
      ? 'Sesión de cada instancia'
      : 'Sesión de cada agente de trabajo'
    const coordinatorSessionSection = byId('launch-coordinator-session-section')
    coordinatorSessionSection.hidden = !launchesWebCoordinator()
    coordinatorProfile.replaceChildren()
    if (launchesWebCoordinator()) {
      const coordinatorCount = requestedCoordinatorCount()
      while (coordinatorPlans.length < coordinatorCount) coordinatorPlans.push({ mode: 'clean', sourceId: '' })
      coordinatorPlans = coordinatorPlans.slice(0, coordinatorCount)
      coordinatorPlans.forEach((plan, index) => {
        renderSessionProfile(coordinatorProfile, plan, `Orquestador Web ${index + 1}`)
      })
    }
    const hasChromeProfilePlan = [...plans, ...(launchesWebCoordinator() ? coordinatorPlans : [])]
      .some(plan => plan.mode === 'chrome-profile')
    byId('launch-profile-copy-consent').hidden = !hasChromeProfilePlan
    const selectedModes = [...new Set(
      [...plans, ...(launchesWebCoordinator() ? coordinatorPlans : [])]
        .map(plan => plan.mode),
    )]
    const sessionHelp = byId('launch-session-help')
    const sessionDescriptions = {
      clean: 'El perfil Relay aislado usa un directorio Chrome independiente con SuperAssistant; no es el modo Invitado de Chrome y no copia cookies ni cuentas. Inicia sesión en esa ventana si quieres asociar una cuenta.',
      authenticated: 'Cuenta autenticada crea un Relay separado y obtiene la sesión de la Master seleccionada. La Master administra esa sesión persistente; no se comparte la carpeta de datos de Chrome. Ambas instancias usan la misma cuenta y cuota.',
      'chrome-profile': 'Copia cookies, almacenamiento y preferencias de todos los sitios del perfil Chrome elegido a una copia aislada; no comparte la ventana ni sincroniza cambios con Chrome. Puede servir para usar «Continuar con Google», pero cada proveedor puede pedir autenticación adicional y debe conceder su propio acceso o suscripción. El inicio de sesión solo se verifica automáticamente para ChatGPT; comprueba el proveedor en cada Relay antes de usarlo. La copia persiste solo en ese Relay.',
    }
    sessionHelp.textContent = selectedModes
      .map(mode => sessionDescriptions[mode])
      .filter(Boolean)
      .join(' ')
    if (!Number.isInteger(nextCount) || nextCount < minimumWorkerCount() || nextCount > max) {
      profiles.replaceChildren()
      if (target.value !== 'adapt') renderLaunchSummary()
      renderLaunchButton()
      return
    }
    while (plans.length < nextCount) {
      plans.push({
        mode: target.value === 'chrome-profile' ? 'chrome-profile' : 'clean',
        sourceId: '',
        chromeProfileDirectory: '',
      })
    }
    plans = plans.slice(0, nextCount)
    profiles.replaceChildren()
    plans.forEach((plan, index) => {
      const label = purpose.value === 'user'
        ? `Instancia ${index + 1}`
        : `Agente de trabajo ${index + 1}`
      renderSessionProfile(profiles, plan, label)
    })
    renderLaunchSummary()
    renderLaunchButton()
  }

  function renderMasterExtensionRow(source) {
    const row = document.createElement('div')
    row.className = 'launch-ext'
    const caption = document.createElement('span')
    caption.textContent = 'Extensión:'
    const select = document.createElement('select')
    select.setAttribute('aria-label', `Versión de la extensión para ${source.name}`)
    select.dataset.extensionFor = source.id
    const status = document.createElement('span')
    status.className = 'launch-ext-status'
    const current = source.extensionVersion || 'default'
    const addOption = (value, text, disabled) => {
      const option = document.createElement('option')
      option.value = value
      option.textContent = text
      option.disabled = disabled === true
      select.appendChild(option)
    }
    addOption('default', 'Predeterminada (la build actual)')
    let currentListed = current === 'default'
    for (const version of saExtensionVersions) {
      const withoutArena = source.platformId === 'arena' && version.supportsArena === false
      addOption(
        version.id,
        [
          version.label || version.id,
          version.manifestVersion ? `v${version.manifestVersion}` : '',
          withoutArena ? 'sin Arena Direct Chat' : '',
        ].filter(Boolean).join(' · '),
        withoutArena && version.id !== current,
      )
      if (version.id === current) currentListed = true
    }
    if (!currentListed) {
      addOption(current, saExtensionVersionsState === 'ready' ? `${current} (ya no está en el catálogo)` : current)
    }
    select.value = current
    if (saExtensionVersionsState === 'loading') {
      select.disabled = true
      status.textContent = 'Cargando versiones…'
    } else if (saExtensionVersionsState === 'error') {
      select.disabled = true
      status.textContent = 'No se pudieron cargar las versiones.'
    } else if (!saExtensionVersions.length && current === 'default') {
      select.disabled = true
      status.textContent = 'Todavía no hay versiones guardadas de la extensión: se usa la predeterminada.'
    } else {
      status.textContent = extensionVersionNotes.get(source.id) || ''
    }
    select.addEventListener('change', () => { void saveMasterExtensionVersion(source, select, status) })
    row.append(caption, select, status)
    return row
  }

  async function saveMasterExtensionVersion(source, select, status) {
    const previous = source.extensionVersion || 'default'
    const requested = select.value
    select.disabled = true
    status.textContent = 'Guardando…'
    try {
      const response = await fetch('/api/master-sessions/extension-version', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceId: source.id,
          extensionVersion: requested === 'default' ? null : requested,
        }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(data.error || `No se pudo guardar la versión de la extensión (HTTP ${response.status}).`)
      }
      source.extensionVersion = data.masterSession && data.masterSession.extensionVersion
        ? data.masterSession.extensionVersion
        : requested
      const note = source.active
        ? 'Guardado. Cierra y vuelve a abrir esta sesión para que use esta versión.'
        : 'Guardado. Se usará la próxima vez que se abra esta sesión.'
      extensionVersionNotes.set(source.id, note)
      status.textContent = note
      if (extensionVersionErrorText && error.textContent === extensionVersionErrorText) error.textContent = ''
      extensionVersionErrorText = ''
    } catch (caught) {
      extensionVersionNotes.delete(source.id)
      select.value = previous
      status.textContent = ''
      extensionVersionErrorText = caught instanceof Error ? caught.message : String(caught)
      error.textContent = extensionVersionErrorText
    } finally {
      select.disabled = false
    }
  }

  function renderMasterSessions() {
    masters.replaceChildren()
    if (!options.masterSessions.length) {
      const empty = document.createElement('div')
      empty.className = 'launch-no-options'
      empty.textContent = masterSessionsReady
        ? 'No hay fuentes Master registradas.'
        : 'Cargando sesiones Master…'
      masters.appendChild(empty)
      return
    }
    for (const source of options.masterSessions) {
      const label = document.createElement('label')
      label.className = 'launch-check'
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.value = source.id
      const text = document.createElement('span')
      const state = source.statusPending
        ? ' · comprobando estado…'
        : source.active
          ? source.authenticationState === 'unverified'
              ? source.platformId === 'useai' && source.canConverse
                ? ' · Use AI composer disponible; autenticación no verificada'
                : source.platformId === 'arena' && source.canConverse
                  ? ' · Direct Chat disponible; autenticación no verificada'
              : ' · autenticación no verificada'
            : (source.authenticated ? ' · autenticada' : ' · requiere inicio de sesión')
          : ' · se abrirá al lanzar'
      text.textContent = `${source.name} · ${source.platformId} · :${source.debugPort}${state}`
      label.append(input, text)
      masters.appendChild(label)
      masters.appendChild(renderMasterExtensionRow(source))
    }
    masters.querySelectorAll('input').forEach(input => input.addEventListener('change', () => {
      renderLaunchHistory(latestOperations, missingPendingLaunch)
      renderLaunchSummary()
      renderLaunchButton()
      void refreshLaunches()
    }))
  }

  async function refreshMasterSessionStatuses() {
    const response = await fetch('/api/status', {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    const data = await response.json()
    if (!response.ok) {
      throw new Error(data.error || `No se pudo consultar el estado (HTTP ${response.status}).`)
    }
    if (!Array.isArray(data.masterSessions)) {
      throw new Error('El servidor no devolvió estados válidos para las sesiones Master.')
    }
    options.masterSessions = data.masterSessions
    masterSessionsReady = true
    renderMasterSessions()
    renderProfiles()
    renderLaunchSummary()
    renderLaunchButton()
  }

  /** Oculta y vacía el informe de revisión previa; el contador invalida cualquier consulta que siga en curso. */
  function clearPreflightReport() {
    const panel = byId('launch-preflight')
    if (!panel) return
    panel.dataset.generation = String(Number(panel.dataset.generation || 0) + 1)
    panel.hidden = true
    delete panel.dataset.verdict
    byId('launch-preflight-body').replaceChildren()
  }

  function renderTarget() {
    const isMaster = target.value === 'master'
    const isLocal = target.value === 'local'
    const isAdapt = target.value === 'adapt'
    const isProfileMaster = target.value === 'profile-master'
    const isChromeProfile = target.value === 'chrome-profile'
    byId('launch-relay-settings').hidden = isMaster || isLocal || isAdapt || isProfileMaster
    byId('launch-master-settings').hidden = !isMaster
    byId('launch-browser-profile-master-settings').hidden = !isProfileMaster
    byId('launch-local-settings').hidden = !isLocal
    byId('launch-adapt-settings').hidden = !isAdapt
    byId('launch-mode-choices').hidden = initialOptions.coordinatorOnly === true
    byId('launch-mode-choices').querySelectorAll('[data-launch-target]').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.launchTarget === target.value))
    })
    byId('launch-preflight-button').hidden = isAdapt
    clearPreflightReport()
    byId('launch-summary').hidden = isAdapt
    byId('launch-error').hidden = isAdapt
    tracking.hidden = isAdapt || trackingText.textContent === ''
    byId('launch-title').textContent = initialOptions.coordinatorOnly === true
      ? 'Iniciar coordinador'
      : isAdapt ? 'Gestionar instancias y conexiones existentes'
        : isProfileMaster ? 'Abrir Perfil Maestro de navegador'
        : isChromeProfile ? 'Lanzar Relay desde una copia de Chrome'
          : 'Lanzar instancias'
    renderLaunchSummary()
    renderLaunchButton()
  }

  function renderCoordinatorControl() {
    const agentMode = purpose.value === 'agent'
    const existingCoordinator = options.agents.find(agent =>
      agent.inWebRelayPool === true &&
      (agent.role === 'primary' || /^orchestrator-\d+$/.test(agent.role || '')) &&
      agent.cdpAlive !== false &&
      agent.status !== 'stopped' && agent.status !== 'error' && agent.status !== 'lost',
    )
    byId('launch-coordinator-field').hidden = !agentMode
    byId('launch-coordinator-count-field').hidden = !launchesWebCoordinator()
    byId('launch-api-model-field').hidden = !agentMode || coordinator.value !== 'api'
    byId('launch-api-model-help').hidden = !agentMode || coordinator.value !== 'api'
    byId('launch-local-coordinator-fields').hidden = !launchesLocalCoordinator()
    byId('launch-coordinator-help').hidden = !agentMode
    byId('launch-coordinator-help').textContent = !agentMode
      ? ''
      : coordinator.value === 'api'
        ? 'El orquestador API planifica y revisa con el modelo configurado; no abre una ventana propia. El número indicado es la cantidad de agentes de trabajo.'
        : coordinator.value === 'web'
        ? 'Con cero workers, el orquestador queda disponible para conversación directa. Para iniciar workers después, detén el pool actual y vuelve a lanzarlo con el equipo completo; no se abre un segundo orquestador Web en paralelo. Todas las ventanas deben pasar la preparación de SuperAssistant.'
          : 'Elige una instancia local compatible (actualmente Antigravity) y verifica su chat y modelo. Elige cero o más workers Relay; no se cambiará ni se creará el chat local automáticamente.'
    const existingCoordinatorNotice = byId('launch-existing-web-coordinator')
    existingCoordinatorNotice.hidden = !agentMode || coordinator.value !== 'web' || !existingCoordinator
    existingCoordinatorNotice.textContent = existingCoordinator
      ? `Ya hay un orquestador Web activo (${existingCoordinator.agentId}, ${existingCoordinator.platformId}, estado ${existingCoordinator.status}). No se abrirá otro. Usa el coordinador activo desde Workspace o detén/retira su pool antes de iniciar uno nuevo.`
      : ''
    renderLaunchButton()
  }

  function enforceMinimumCount() {
    const max = maximumWorkerCount()
    const min = minimumWorkerCount()
    count.min = String(min)
    count.max = String(max)
    if (Number(count.value) < min) count.value = String(min)
    if (Number(count.value) > max) count.value = String(max)
  }

  function renderPlatformHelp() {
    const selected = options.platforms.find(item => item.id === platform.value)
    byId('launch-platform-help').textContent = selected?.description || ''
  }

  overlay.querySelectorAll('input[name="launch-master-mode"]').forEach(input =>
    input.addEventListener('change', renderTarget),
  )
  purpose.addEventListener('change', () => {
    applyDefaultInstanceCount()
    enforceMinimumCount()
    renderCoordinatorControl()
    renderProfiles()
    renderTarget()
  })
  apiModel.addEventListener('change', () => {
    renderLaunchSummary()
    renderLaunchButton()
  })
  localCoordinatorInstance.addEventListener('change', () => {
    verifiedLocalCoordinator = undefined
    void loadLocalCoordinatorConversations()
  })
  localCoordinatorConversation.addEventListener('change', () => {
    verifiedLocalCoordinator = undefined
    localCoordinatorStatus.textContent = 'Verifica esta conversación y su modelo antes de continuar.'
    renderLaunchSummary()
    renderLaunchButton()
  })
  byId('launch-local-coordinator-verify').addEventListener('click', () => {
    void verifyLocalCoordinator()
  })
  byId('launch-local-coordinator-launch').addEventListener('click', async event => {
    const button = event.currentTarget
    const antigravity = options.localPlatforms.find(item => item.id === 'antigravity')
    if (!antigravity?.installed) {
      localCoordinatorStatus.textContent = antigravity
        ? 'Antigravity no está instalada. Revisa la ubicación indicada por el detector de aplicaciones locales.'
        : 'No se pudo detectar Antigravity en este equipo.'
      return
    }
    button.disabled = true
    localCoordinatorStatus.textContent = 'Solicitando el inicio de Antigravity…'
    try {
      const requestId = await submitLaunch({
        type: 'launch',
        target: 'local',
        platformId: 'antigravity',
        registerAsWorkspaceWorker: true,
      })
      if (!requestId) throw new Error('No se confirmó la solicitud de inicio de Antigravity.')
      requestedLocalCoordinatorLaunchId = requestId
      localCoordinatorStatus.textContent = 'Antigravity está iniciando; esperando confirmación para cargar sus chats…'
      await refreshLaunches()
    } catch (caught) {
      localCoordinatorStatus.textContent = caught instanceof Error ? caught.message : String(caught)
    } finally {
      button.disabled = false
    }
  })
  coordinator.addEventListener('change', () => {
    if (coordinator.value === 'web' && Number(coordinatorCountInput.value) < 1) {
      coordinatorCountInput.value = '1'
    }
    applyDefaultInstanceCount()
    enforceMinimumCount()
    renderCoordinatorControl()
    renderProfiles()
    renderTarget()
  })
  coordinatorCountInput.addEventListener('input', () => {
    const next = Number(coordinatorCountInput.value)
    if (Number.isInteger(next) && next >= 1 && next < 20) {
      applyDefaultInstanceCount()
      enforceMinimumCount()
      renderProfiles()
      renderTarget()
    } else {
      renderLaunchSummary()
      renderLaunchButton()
    }
  })
  count.addEventListener('input', () => {
    countCustomized = true
    renderProfiles()
  })
  byId('launch-master-register-worker').addEventListener('change', () => {
    if (byId('launch-master-register-worker').checked) {
      byId('launch-master-prepare-sa').checked = true
    }
    renderLaunchSummary()
    renderLaunchButton()
  })
  byId('launch-master-prepare-sa').addEventListener('change', () => {
    renderLaunchSummary()
    renderLaunchButton()
  })
  platform.addEventListener('change', () => {
    const defaultSessionMode = target.value === 'chrome-profile' ? 'chrome-profile' : 'clean'
    plans = plans.map(() => ({
      mode: defaultSessionMode,
      sourceId: '',
      chromeProfileDirectory: '',
    }))
    coordinatorPlans = coordinatorPlans.map(() => ({
      mode: defaultSessionMode,
      sourceId: '',
      chromeProfileDirectory: '',
    }))
    renderPlatformHelp()
    renderProfiles()
  })
  async function submitLaunch(payload) {
    if (payload.target === 'master' ? !masterSessionsReady : !optionsReady) return undefined
    const payloadScope = launchScopeForPayload(payload)
    const saved = pendingLaunch(payloadScope)
    const savedMatches = saved &&
      sameLaunchScope(launchScopeForPayload(saved.payload), payloadScope)
    if (hasUnresolvedLaunch(payloadScope) || savedMatches) {
      const detail = 'Ya existe una solicitud de lanzamiento de esta aplicación cuyo resultado no está confirmado. Consulta su estado e inspecciona las instancias antes de intentar otra vez.'
      error.textContent = detail
      tracking.hidden = false
      trackingText.textContent = detail
      return undefined
    }
    if (requestInProgress) return undefined
    submitting = true
    requestInProgress = true
    submit.disabled = true
    submit.textContent = 'Registrando lanzamiento...'
    let requestId
    try {
      const request = saved || { id: crypto.randomUUID(), payload }
      requestId = request.id
      localStorage.setItem(scopedPendingKey(payloadScope), JSON.stringify(request))
      await sendStoredLaunch(request)
      if (payload.target === 'master') {
        masterLaunchesAwaitingStatusRefresh.add(requestId)
      }
    } catch (caught) {
      if (pendingLaunch(payloadScope)?.id !== requestId) requestId = undefined
      error.textContent = caught instanceof Error ? caught.message : String(caught)
    }
    await refreshLaunches()
    requestInProgress = false
    return requestId
  }

  async function refreshLocalCoordinatorInstances() {
    const response = await fetch('/api/status', { cache: 'no-store' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || `No se pudo actualizar Antigravity (HTTP ${response.status}).`)
    options.localInstances = Array.isArray(data.localInstances) ? data.localInstances : []
    const readyAntigravity = options.localInstances.filter(instance =>
      instance.platformId === 'antigravity' && instance.status === 'ready',
    )
    const previousSelection = localCoordinatorInstance.value
    localCoordinatorInstance.replaceChildren()
    for (const instance of readyAntigravity) {
      const option = document.createElement('option')
      option.value = instance.id
      option.textContent = `${instance.platformName || 'Antigravity'} · PID ${instance.pid ?? 'desconocido'}`
      localCoordinatorInstance.appendChild(option)
    }
    if (readyAntigravity.length === 0) {
      const option = document.createElement('option')
      option.value = ''
      option.textContent = 'No hay una aplicación local compatible lista'
      localCoordinatorInstance.appendChild(option)
    } else {
      localCoordinatorInstance.value = readyAntigravity.some(instance => instance.id === previousSelection)
        ? previousSelection
        : readyAntigravity.at(-1).id
    }
    verifiedLocalCoordinator = undefined
    await loadLocalCoordinatorConversations()
    renderLaunchSummary()
    renderLaunchButton()
  }

  async function refreshChromeProfiles() {
    const response = await fetch('/api/status', { cache: 'no-store' })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || `No se pudieron actualizar los perfiles Chrome (HTTP ${response.status}).`)
    options.chromeProfiles = Array.isArray(data.chromeProfiles) ? data.chromeProfiles : []
    renderProfiles()
  }

  async function loadLocalCoordinatorConversations() {
    const requestId = ++localConversationRequest
    localCoordinatorConversations = []
    const previousSelection = localCoordinatorConversation.value
    localCoordinatorConversation.replaceChildren()
    const instanceId = localCoordinatorInstance.value
    if (!instanceId) {
      localCoordinatorStatus.textContent = 'No hay una aplicación local compatible seleccionada.'
      renderLaunchButton()
      return
    }
    localCoordinatorStatus.textContent = 'Cargando conversaciones locales…'
    try {
      const response = await fetch('/api/workspace/local-conversations?platform=antigravity')
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
      if (requestId !== localConversationRequest) return
      const scan = Array.isArray(result)
        ? result.find(item => item.platformId === 'antigravity')
        : result
      if (scan?.error) throw new Error(scan.error)
      localCoordinatorConversations = Array.isArray(scan?.conversations) ? scan.conversations : []
      const newConversation = document.createElement('option')
      newConversation.value = 'new'
      newConversation.textContent = 'Chat nuevo dedicado · recomendado'
      localCoordinatorConversation.appendChild(newConversation)
      for (const conversation of localCoordinatorConversations) {
        const option = document.createElement('option')
        option.value = conversation.id
        option.textContent = `${conversation.title || conversation.id}${conversation.isActive ? ' · activa' : ''}`
        localCoordinatorConversation.appendChild(option)
      }
      localCoordinatorConversation.value = localCoordinatorConversations.some(item => item.id === previousSelection)
        ? previousSelection
        : 'new'
      localCoordinatorStatus.textContent = localCoordinatorConversations.length
        ? 'Chat nuevo dedicado seleccionado. También puedes elegir un chat existente; verifica el modelo visible.'
        : 'Chat nuevo dedicado seleccionado. Verifica el modelo visible antes de continuar.'
    } catch (caught) {
      if (requestId !== localConversationRequest) return
      localCoordinatorStatus.textContent = `No se pudieron cargar los chats de Antigravity: ${caught instanceof Error ? caught.message : String(caught)}`
    }
    renderLaunchSummary()
    renderLaunchButton()
  }

  async function verifyLocalCoordinator() {
    const instanceId = localCoordinatorInstance.value
    const conversationId = localCoordinatorConversation.value
    verifiedLocalCoordinator = undefined
    if (!instanceId || !conversationId) {
      localCoordinatorStatus.textContent = 'Selecciona una instancia y una conversación antes de verificar.'
      renderLaunchButton()
      return
    }
    const verifyButton = byId('launch-local-coordinator-verify')
    verifyButton.disabled = true
    localCoordinatorStatus.textContent = 'Abriendo el chat seleccionado y comprobando el modelo…'
    try {
      const response = await fetch('/api/workspace/local-conversation/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId, conversationId }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
      if (result.conversationId !== conversationId ||
        typeof result.model !== 'string' || !result.model.trim()) {
        throw new Error('La aplicación local no confirmó el chat o el modelo visible.')
      }
      verifiedLocalCoordinator = { instanceId, conversationId, model: result.model.trim() }
      localCoordinatorStatus.textContent =
        `Verificado: ${result.model.trim()}. Antes de enviar, OpenMCP comprobará de nuevo este modelo.`
    } catch (caught) {
      localCoordinatorStatus.textContent =
        `No se pudo verificar el chat/modelo: ${caught instanceof Error ? caught.message : String(caught)}`
    } finally {
      verifyButton.disabled = false
      renderLaunchSummary()
      renderLaunchButton()
    }
  }

  const PREFLIGHT_VERDICT_LABEL = { ready: 'LISTO', caution: 'CON AVISOS', blocked: 'CON PROBLEMAS' }
  const PREFLIGHT_LEVEL_ICON = { ok: '✔', warning: '⚠', error: '✖' }
  let preflightRunning = false

  /** Misma información que el lanzamiento real, pero solo la que entiende la verificación previa. */
  function buildPreflightRequest() {
    if (target.value === 'profile-master') return { request: { target: 'profile-master' } }
    if (target.value === 'local') return { request: { target: 'local' } }
    if (target.value === 'master') {
      const masterSessionSourceIds = [...masters.querySelectorAll('input:checked')].map(input => input.value)
      if (!masterSessionSourceIds.length) return { problem: 'Selecciona al menos una Master Session para revisarla.' }
      return { request: { target: 'master', masterSessionSourceIds, prepareSuperAssistant: true } }
    }
    const request = { target: 'relay', platformId: platform.value }
    const total = Number(count.value) + (launchesWebCoordinator() ? requestedCoordinatorCount() : 0)
    if (Number.isInteger(total) && total >= 1 && total <= 100) request.instanceCount = total
    return { request }
  }

  function renderPreflightReport(report) {
    const panel = byId('launch-preflight')
    const body = byId('launch-preflight-body')
    body.replaceChildren()
    panel.dataset.verdict = PREFLIGHT_VERDICT_LABEL[report.verdict] ? report.verdict : 'caution'
    const summary = document.createElement('p')
    summary.className = 'launch-preflight-summary'
    summary.textContent = `${PREFLIGHT_VERDICT_LABEL[report.verdict] || 'REVISADO'} · ${String(report.summary || '')}`
    body.append(summary)
    for (const check of Array.isArray(report.checks) ? report.checks : []) {
      const level = PREFLIGHT_LEVEL_ICON[check.level] ? check.level : 'warning'
      const item = document.createElement('div')
      item.className = `launch-preflight-check ${level}`
      const owner = check.subject && check.subject !== 'general' ? `[${check.subject}] ` : ''
      const title = document.createElement('strong')
      title.textContent = `${PREFLIGHT_LEVEL_ICON[level]} ${owner}${String(check.title || '')}`
      const detail = document.createElement('div')
      detail.textContent = String(check.detail || '')
      item.append(title, detail)
      if (check.action) {
        const action = document.createElement('div')
        action.className = 'launch-preflight-action'
        action.textContent = `→ ${String(check.action)}`
        item.append(action)
      }
      if (check.technical) {
        const more = document.createElement('details')
        const label = document.createElement('summary')
        label.textContent = 'Detalle técnico'
        const code = document.createElement('code')
        code.textContent = String(check.technical)
        more.append(label, code)
        item.append(more)
      }
      body.append(item)
    }
    panel.hidden = false
  }

  async function runPreflight() {
    if (preflightRunning || target.value === 'adapt') return
    error.textContent = ''
    const built = buildPreflightRequest()
    if (built.problem) {
      error.textContent = built.problem
      return
    }
    const button = byId('launch-preflight-button')
    const generation = byId('launch-preflight').dataset.generation
    preflightRunning = true
    button.disabled = true
    button.textContent = 'Revisando…'
    try {
      const response = await fetch('/api/launch-preflight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(built.request),
      })
      const report = await response.json()
      if (!response.ok) throw new Error(report.error || `HTTP ${response.status}`)
      if (byId('launch-preflight').dataset.generation !== generation) return
      renderPreflightReport(report)
    } catch (caught) {
      error.textContent = `No se pudo completar la revisión previa: ${caught instanceof Error ? caught.message : String(caught)}`
    } finally {
      preflightRunning = false
      button.disabled = false
      button.textContent = 'Revisar antes de lanzar'
    }
  }

  byId('launch-preflight-button').addEventListener('click', () => { void runPreflight() })

  submit.addEventListener('click', () => {
    if (target.value === 'adapt') return
    error.textContent = ''
    if (target.value === 'profile-master') {
      void submitLaunch({
        type: 'launch',
        target: 'profile-master',
        platformId: 'google-profile-master',
      })
      return
    }
    if (target.value === 'local') {
      const localPlatformSelect = byId('launch-local-platform')
      if (!localPlatformSelect?.value) {
        error.textContent = 'Selecciona una aplicación local.'
        return
      }
      void submitLaunch({
        type: 'launch',
        target: 'local',
        platformId: localPlatformSelect.value,
        registerAsWorkspaceWorker: true,
      })
      return
    }
    if (target.value === 'master') {
      const masterSessionSourceIds = [...masters.querySelectorAll('input:checked')].map(input => input.value)
      if (!masterSessionSourceIds.length) {
        error.textContent = 'Selecciona al menos una Master Session.'
        return
      }
      void submitLaunch({
        type: 'launch',
        target: 'master',
        platformId: 'master',
        masterSessionSourceIds,
        prepareSuperAssistant: true,
        registerAsWorkspaceWorker: byId('launch-master-register-worker').checked,
      })
      return
    }
    const coordinatorNumber = requestedCoordinatorCount()
    if (launchesWebCoordinator() &&
      (!Number.isInteger(coordinatorNumber) || coordinatorNumber < 1 || coordinatorNumber > 19)) {
      error.textContent = 'Selecciona entre 1 y 19 candidatos a orquestador Web.'
      return
    }
    const number = Number(count.value)
    const max = maximumWorkerCount()
    if (!Number.isInteger(number) || number < minimumWorkerCount() || number > max) {
      error.textContent = launchesWebCoordinator() || launchesLocalCoordinator()
        ? `Selecciona entre ${minimumWorkerCount()} y ${max} agentes de trabajo para que quepan junto a las ventanas candidatas a orquestador (máximo 20 instancias en total).`
        : `Selecciona entre 1 y ${max} ${purpose.value === 'user' ? 'instancias' : 'agentes de trabajo'}.`
      return
    }
    if (coordinatesTasks() && coordinator.value === 'api' &&
      !options.apiOrchestratorModels.some(model => model.id === apiModel.value)) {
      error.textContent = 'Selecciona un modelo Gemini API disponible para el orquestador.'
      return
    }
    if (launchesLocalCoordinator() &&
      (!verifiedLocalCoordinator ||
        verifiedLocalCoordinator.instanceId !== localCoordinatorInstance.value ||
        verifiedLocalCoordinator.conversationId !== localCoordinatorConversation.value)) {
      error.textContent = 'Verifica la instancia, el chat y su modelo antes de preparar el coordinador local.'
      return
    }
    const workerInstances = plans.slice(0, number).map(plan => ({
      sessionMode: plan.mode,
      ...(plan.mode === 'authenticated' && plan.sourceId
        ? { masterSessionSourceId: plan.sourceId }
        : {}),
      ...(plan.mode === 'chrome-profile' && plan.chromeProfileDirectory
        ? { chromeProfileDirectory: plan.chromeProfileDirectory }
        : {}),
    }))
    const missingWorkerSource = workerInstances.findIndex(instance =>
      instance.sessionMode === 'authenticated' && !instance.masterSessionSourceId,
    )
    if (missingWorkerSource !== -1) {
      error.textContent = `Selecciona la cuenta Master para el agente de trabajo ${missingWorkerSource + 1}.`
      return
    }
    const missingWorkerChromeProfile = workerInstances.findIndex(instance =>
      instance.sessionMode === 'chrome-profile' && !instance.chromeProfileDirectory,
    )
    if (missingWorkerChromeProfile !== -1) {
      error.textContent = `Selecciona el perfil Chrome para el agente de trabajo ${missingWorkerChromeProfile + 1}.`
      return
    }
    const coordinatorInstances = launchesWebCoordinator()
      ? coordinatorPlans.slice(0, requestedCoordinatorCount()).map(plan => ({
        sessionMode: plan.mode,
        ...(plan.mode === 'authenticated' && plan.sourceId
          ? { masterSessionSourceId: plan.sourceId }
          : {}),
        ...(plan.mode === 'chrome-profile' && plan.chromeProfileDirectory
          ? { chromeProfileDirectory: plan.chromeProfileDirectory }
          : {}),
      }))
      : []
    const missingCoordinatorSource = coordinatorInstances.findIndex(instance =>
      instance.sessionMode === 'authenticated' && !instance.masterSessionSourceId,
    )
    if (missingCoordinatorSource !== -1) {
      error.textContent = `Selecciona la Master Session para el orquestador Web ${missingCoordinatorSource + 1}.`
      return
    }
    const missingCoordinatorChromeProfile = coordinatorInstances.findIndex(instance =>
      instance.sessionMode === 'chrome-profile' && !instance.chromeProfileDirectory,
    )
    if (missingCoordinatorChromeProfile !== -1) {
      error.textContent = `Selecciona el perfil Chrome para el orquestador Web ${missingCoordinatorChromeProfile + 1}.`
      return
    }
    const hasChromeProfile = [...coordinatorInstances, ...workerInstances]
      .some(instance => instance.sessionMode === 'chrome-profile')
    if (hasChromeProfile && !byId('launch-profile-copy-approved').checked) {
      error.textContent = 'Confirma que autorizas copiar el perfil Chrome seleccionado.'
      return
    }
    const instances = [...coordinatorInstances, ...workerInstances]
    void submitLaunch({
      type: 'launch',
      target: 'relay',
      platformId: platform.value,
      purpose: purpose.value,
      ...(purpose.value === 'agent'
        ? {
          coordinateTasks: coordinatesTasks(),
          orchestratorBrain: launchesWebCoordinator() ? 'web' : launchesLocalCoordinator() ? 'local' : 'api',
          ...(!launchesWebCoordinator() && !launchesLocalCoordinator()
            ? { apiOrchestratorModel: apiModel.value }
            : {}),
          ...(launchesLocalCoordinator() && verifiedLocalCoordinator
            ? {
              localCoordinatorInstanceId: verifiedLocalCoordinator.instanceId,
              localCoordinatorConversationId: verifiedLocalCoordinator.conversationId,
              localCoordinatorModel: verifiedLocalCoordinator.model,
            }
            : {}),
          launchCoordinator: launchesWebCoordinator(),
          ...(launchesWebCoordinator() ? { coordinatorCount: coordinatorInstances.length } : {}),
        }
        : {}),
      count: instances.length,
      instances,
      ...(hasChromeProfile ? { allowChromeProfileCopy: true } : {}),
    })
  })

  fetch('/api/master-sessions', { cache: 'no-store' })
    .then(response => {
      if (!response.ok) throw new Error(`No se pudieron cargar las sesiones Master (HTTP ${response.status}).`)
      return response.json()
    })
    .then(data => {
      options.masterSessions = Array.isArray(data.masterSessions) ? data.masterSessions : []
      masterSessionsReady = true
      renderMasterSessions()
      renderLaunchButton()
    })
    .catch(caught => {
      if (closed) return
      error.textContent = caught instanceof Error ? caught.message : String(caught)
    })

  fetch('/api/sa-extension-versions', { cache: 'no-store' })
    .then(response => {
      if (!response.ok) throw new Error(`No se pudieron cargar las versiones de la extensión (HTTP ${response.status}).`)
      return response.json()
    })
    .then(data => {
      if (closed) return
      saExtensionVersions = Array.isArray(data.extensionVersions) ? data.extensionVersions : []
      saExtensionVersionsState = 'ready'
      renderMasterSessions()
    })
    .catch(() => {
      if (closed) return
      saExtensionVersionsState = 'error'
      renderMasterSessions()
    })

  fetch('/api/status')
    .then(response => {
      if (!response.ok) throw new Error(`No se pudo cargar el estado del workspace (HTTP ${response.status}).`)
      return response.json()
    })
    .then(data => {
      options = {
        platforms: Array.isArray(data.platforms) ? data.platforms : [],
        masterSessions: Array.isArray(data.masterSessions) ? data.masterSessions : [],
        chromeProfiles: Array.isArray(data.chromeProfiles) ? data.chromeProfiles : [],
        localPlatforms: Array.isArray(data.localPlatforms) ? data.localPlatforms : [],
        localInstances: Array.isArray(data.localInstances) ? data.localInstances : [],
        agents: Array.isArray(data.agents) ? data.agents : [],
        mcpExecutionMode: data.mcpExecutionMode === 'web' ? 'web' : 'api',
        apiOrchestratorModels: Array.isArray(data.apiOrchestratorModels)
          ? data.apiOrchestratorModels
          : [],
      }
      masterSessionsReady = true
      error.textContent = ''
      if (options.platforms.length === 0) throw new Error('El servidor no anunció plataformas web disponibles.')
      const masterPrepareSa = byId('launch-master-prepare-sa')
      const masterRegisterWorker = byId('launch-master-register-worker')
      const masterModeHelp = byId('launch-master-mode-help')
      const webMode = options.mcpExecutionMode === 'web'
      masterPrepareSa.checked = true
      masterPrepareSa.disabled = true
      masterRegisterWorker.disabled = !webMode
      masterModeHelp.textContent = webMode
        ? 'SuperAssistant se prepara y verifica siempre; registrar la cuenta como worker es opcional.'
        : 'SuperAssistant se prepara y verifica siempre. Para registrar la cuenta como worker, cambia a Web con /mode.'
      for (const model of options.apiOrchestratorModels) {
        if (typeof model?.id !== 'string' || typeof model?.label !== 'string') continue
        const option = document.createElement('option')
        option.value = model.id
        option.textContent = model.label
        apiModel.appendChild(option)
      }
      const savedModel = options.apiOrchestratorModels.some(model => model.id === data.apiOrchestratorModel)
        ? data.apiOrchestratorModel
        : options.apiOrchestratorModels[0]?.id
      if (savedModel) apiModel.value = savedModel
      const readyAntigravity = options.localInstances.filter(instance =>
        instance.platformId === 'antigravity' && instance.status === 'ready',
      )
      for (const instance of readyAntigravity) {
        const option = document.createElement('option')
        option.value = instance.id
        option.textContent = `${instance.platformName || 'Antigravity'} · PID ${instance.pid ?? 'desconocido'}`
        localCoordinatorInstance.appendChild(option)
      }
      if (readyAntigravity.length === 0) {
        const option = document.createElement('option')
        option.value = ''
        option.textContent = 'Inicia Antigravity desde “Aplicación local” primero'
        localCoordinatorInstance.appendChild(option)
      } else {
        localCoordinatorInstance.value = readyAntigravity[0].id
      }
      for (const item of options.platforms) {
        const option = document.createElement('option')
        option.value = item.id
        option.textContent = item.name
        platform.appendChild(option)
      }
      // Populate local platforms
      const localPlatformSelect = byId('launch-local-platform')
      if (localPlatformSelect && options.localPlatforms.length) {
        const placeholder = document.createElement('option')
        placeholder.value = ''
        placeholder.textContent = 'Selecciona una aplicación...'
        localPlatformSelect.appendChild(placeholder)
        for (const item of options.localPlatforms) {
          const option = document.createElement('option')
          option.value = item.id
          option.textContent = `${item.name}${item.installed ? '' : ' (no instalado)'}`
          option.disabled = !item.installed
          localPlatformSelect.appendChild(option)
        }
        localPlatformSelect.addEventListener('change', () => {
          const selected = options.localPlatforms.find(p => p.id === localPlatformSelect.value)
          byId('launch-local-help').textContent = selected?.description || ''
          const modelHelp = byId('launch-local-model-help')
          modelHelp.hidden = selected?.id !== 'antigravity'
          modelHelp.textContent = selected?.id === 'antigravity'
            ? 'El lanzamiento no cambia el modelo. En el chat del coordinador, pulsa Verificar en la tarjeta Orquestador para cargar los chats y modelos disponibles; elegir un modelo allí no envía un mensaje. En otras instancias locales, el modelo se elige dentro de Antigravity y luego se verifica al abrir el chat en Workspace.'
            : ''
          const statusEl = byId('launch-local-status')
          if (selected) {
            if (selected.installed) {
              const location = selected.launchMethod === 'msix'
                ? (selected.version ? `v${selected.version} (Microsoft Store)` : 'Microsoft Store')
                : (selected.executablePath || 'ruta detectada')
              statusEl.textContent = `✓ Instalado · ${location}`
            } else {
              statusEl.textContent = '✗ No detectado en el sistema'
            }
          } else {
            statusEl.textContent = ''
          }
          renderTarget()
        })
      } else if (localPlatformSelect) {
        const option = document.createElement('option')
        option.value = ''
        option.textContent = 'No se detectaron aplicaciones locales'
        localPlatformSelect.appendChild(option)
      }
      renderMasterSessions()
      renderPlatformHelp()
      renderCoordinatorControl()
      renderProfiles()
      renderTarget()
      if (readyAntigravity.length > 0 && target.value !== 'adapt') {
        void loadLocalCoordinatorConversations()
      }
      optionsReady = true
      byId('launch-target-field').querySelector('span').textContent = 'Tipo de inicio'
      renderLaunchButton()
      if (target.value === 'adapt' && typeof window.loadWorkspaceMcpConnections === 'function') {
        void window.loadWorkspaceMcpConnections()
      }
    })
    .catch(caught => {
      error.textContent = caught instanceof Error ? caught.message : String(caught)
    })
}

if (typeof window !== 'undefined') window.createLaunchDialog = createLaunchDialog
if (typeof window !== 'undefined') {
  window.createCoordinatorLaunchDialog = () => createLaunchDialog({ coordinatorOnly: true })
}
