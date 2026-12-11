// vercelBridge.js — Transparent WebSocket-over-HTTP bridge for Vercel Serverless + Out-of-the-Box Web Relay Stream Tap
(function () {
  'use strict';

  const isLocalHost = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  const STORAGE_LOCAL_BRIDGE_KEY = 'openmcp_local_bridge_url';

  function getLocalBridgeUrl() {
    try {
      return localStorage.getItem(STORAGE_LOCAL_BRIDGE_KEY) || '';
    } catch {
      return '';
    }
  }

  // If running on Vercel (not localhost), provide a WebSocket implementation backed by /api/ws
  // (or by the user's local 127.0.0.1:3007 if configured and reachable).
  if (!isLocalHost) {
    const NativeWebSocket = window.WebSocket;

    // Intercept fetch if the user enabled direct Local Bridge to 127.0.0.1:3007
    const origFetch = window.fetch.bind(window);
    window.fetch = async function (input, init) {
      const localBase = getLocalBridgeUrl();
      if (localBase && typeof input === 'string' && input.startsWith('/api/')) {
        try {
          const targetUrl = localBase.replace(/\/$/, '') + input;
          return await origFetch(targetUrl, init);
        } catch {
          // Fallback to Vercel Serverless API
        }
      }
      return origFetch(input, init);
    };

    class VercelWorkspaceSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0; // CONNECTING
        this.onopen = null;
        this.onclose = null;
        this.onmessage = null;
        this.onerror = null;
        this._pollTimer = null;
        this._closed = false;
        this._lastSeq = 0;
        this._nativeWs = null;
        this._init();
      }

      _init() {
        const localBase = getLocalBridgeUrl();
        if (localBase) {
          try {
            const wsUrl = localBase.replace(/^http/i, 'ws');
            const nws = new NativeWebSocket(wsUrl);
            let opened = false;
            const timeout = setTimeout(() => {
              if (!opened) {
                try { nws.close(); } catch {}
                this._startHttpBridge();
              }
            }, 1800);
            nws.onopen = (ev) => {
              opened = true;
              clearTimeout(timeout);
              this._nativeWs = nws;
              this.readyState = 1;
              if (typeof this.onopen === 'function') this.onopen(ev);
            };
            nws.onmessage = (ev) => {
              if (typeof this.onmessage === 'function') this.onmessage(ev);
            };
            nws.onclose = (ev) => {
              if (opened && !this._closed) {
                this.readyState = 3;
                if (typeof this.onclose === 'function') this.onclose(ev);
              }
            };
            nws.onerror = () => {
              if (!opened) {
                clearTimeout(timeout);
                this._startHttpBridge();
              }
            };
            return;
          } catch {
            // Fallback to HTTP bridge
          }
        }
        this._startHttpBridge();
      }

      async _startHttpBridge() {
        try {
          const res = await origFetch('/api/ws?after=0', { cache: 'no-store' });
          const data = await res.json();
          if (this._closed) return;
          this.readyState = 1; // OPEN
          if (typeof this.onopen === 'function') {
            this.onopen({ type: 'open' });
          }
          if (data && Array.isArray(data.events) && data.events.length > 0) {
            this._lastSeq = data.lastSeq || this._lastSeq;
            if (typeof this.onmessage === 'function') {
              this.onmessage({ data: JSON.stringify({ type: 'catchup', events: data.events }) });
            }
          }
          this._pollTimer = setInterval(() => this._poll(), 2000);
        } catch (err) {
          this.readyState = 3;
          if (typeof this.onerror === 'function') this.onerror(err);
          if (typeof this.onclose === 'function') this.onclose({ type: 'close' });
        }
      }

      async _poll() {
        if (this._closed || this.readyState !== 1) return;
        try {
          const res = await origFetch('/api/ws?after=' + this._lastSeq, { cache: 'no-store' });
          if (!res.ok) return;
          const data = await res.json();
          if (data && typeof data.lastSeq === 'number') {
            this._lastSeq = data.lastSeq;
          }
          if (data && Array.isArray(data.events)) {
            for (const ev of data.events) {
              if (typeof this.onmessage === 'function') {
                this.onmessage({ data: JSON.stringify(ev) });
              }
            }
          }
        } catch {
          // Ignore transient poll errors
        }
      }

      async send(raw) {
        if (this._nativeWs && this._nativeWs.readyState === 1) {
          this._nativeWs.send(raw);
          return;
        }
        try {
          const res = await origFetch('/api/ws', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: typeof raw === 'string' ? raw : JSON.stringify(raw),
          });
          const data = await res.json();
          if (data && typeof data.lastSeq === 'number') {
            this._lastSeq = data.lastSeq;
          }
          if (data && Array.isArray(data.events)) {
            for (const ev of data.events) {
              if (typeof this.onmessage === 'function') {
                this.onmessage({ data: JSON.stringify(ev) });
              }
            }
          }
        } catch (err) {
          console.error('[VercelWorkspaceSocket] send error:', err);
        }
      }

      close() {
        this._closed = true;
        this.readyState = 3;
        if (this._pollTimer) clearInterval(this._pollTimer);
        if (this._nativeWs) {
          try { this._nativeWs.close(); } catch {}
        }
      }
    }

    VercelWorkspaceSocket.CONNECTING = 0;
    VercelWorkspaceSocket.OPEN = 1;
    VercelWorkspaceSocket.CLOSING = 2;
    VercelWorkspaceSocket.CLOSED = 3;
    window.WebSocket = VercelWorkspaceSocket;
  }

  // Build Bookmarklet code for In-Tab SSE Network Stream Tap (Zero-CDP / No port 9222 required)
  function buildStreamTapBookmarklet() {
    const origin = location.origin;
    const code = `(function(){if(window.__OPENMCP_TAP__){alert('OpenMCP Stream Tap ya está activo en esta pestaña.');return;}window.__OPENMCP_TAP__=true;const ORIGIN='${origin}';const host=location.hostname;const platformId=host.includes('chatgpt')||host.includes('openai')?'chatgpt':host.includes('claude')?'claude':host.includes('gemini')||host.includes('google')?'gemini':host.includes('deepseek')?'deepseek':host.includes('moonshot')||host.includes('kimi')?'kimi':'chatgpt';const agentId=platformId+'-stream-tap-'+Math.random().toString(36).slice(2,6);if(navigator.wakeLock){navigator.wakeLock.request('screen').catch(()=>{});}const badge=document.createElement('div');badge.style.cssText='position:fixed;bottom:14px;right:14px;z-index:999999;background:#0d1117;color:#a3f5d6;border:1px solid #36b37e;padding:8px 12px;border-radius:6px;font:12px system-ui,sans-serif;box-shadow:0 4px 12px rgba(0,0,0,0.5)';badge.textContent='🔗 OpenMCP Tap activo ('+agentId+')';document.body.appendChild(badge);fetch(ORIGIN+'/api/launch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({target:'relay',platformId,count:1,sessionMode:'clean',customAgentId:agentId})}).catch(()=>{});const origFetch=window.fetch;window.fetch=async function(...args){const res=await origFetch.apply(this,args);try{const ct=res.headers.get('content-type')||'';if(ct.includes('text/event-stream')&&res.body){const clone=res.clone();const reader=clone.body.getReader();const dec=new TextDecoder();let full='';(async()=>{while(true){const {done,value}=await reader.read();if(done)break;full+=dec.decode(value,{stream:true});}if(full.length>20){fetch(ORIGIN+'/api/workspace/instance-chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({instanceId:agentId,conversationId:'main',text:'[Stream SSE capturado en vivo]',streamTapResponse:full.slice(0,4000)})}).catch(()=>{});}})();}}catch{}return res;};})();`;
    return 'javascript:' + encodeURIComponent(code);
  }

  function injectRelayConnectorDialog() {
    const headerRight = document.getElementById('header-right');
    if (!headerRight || document.getElementById('openmcp-connector-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'openmcp-connector-btn';
    btn.type = 'button';
    btn.className = 'workspace-settings-button';
    btn.textContent = '⚡ Conector Relay';
    btn.title = 'Conectar pestañas IA sin puerto 9222 (Stream Tap) o enlazar /mcp workspace local';
    btn.onclick = () => {
      const dlg = document.getElementById('openmcp-connector-dialog');
      if (dlg) dlg.showModal();
    };

    const settingsBtn = headerRight.querySelector('.workspace-settings-button');
    if (settingsBtn) {
      headerRight.insertBefore(btn, settingsBtn);
    } else {
      headerRight.prepend(btn);
    }

    const dialog = document.createElement('dialog');
    dialog.id = 'openmcp-connector-dialog';
    dialog.className = 'workspace-settings';
    const currentLocal = getLocalBridgeUrl();
    const bookmarkletHref = buildStreamTapBookmarklet();

    dialog.innerHTML = `
      <form method="dialog" class="settings-content">
        <h2>⚡ Conector Web Relay y Puente Local</h2>
        <p class="settings-description">Opciones avanzadas para conectar tus interfaces web de IA (ChatGPT, Claude, Gemini, DeepSeek, Kimi) de forma mucho más eficiente que lanzando Chrome por puerto 9222.</p>

        <section class="settings-section">
          <h3>1. In-Tab Network Stream Tap (Sin Puerto 9222 ni copia de perfiles)</h3>
          <p class="settings-description">Arrastra el botón de abajo a tu barra de marcadores y haz clic en él cuando estés dentro de una pestaña ya abierta y autenticada de ChatGPT, Claude, Gemini, DeepSeek o Kimi. Intercepta directamente el flujo de red SSE (<code>window.fetch</code> <code>text/event-stream</code>) y activa <code>navigator.wakeLock</code> sin depender de selectores CSS frágiles ni reiniciar Chrome.</p>
          <div style="margin:10px 0;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <a href="${bookmarkletHref}" onclick="event.preventDefault();navigator.clipboard.writeText(this.href);this.textContent='✓ Bookmarklet copiado (o arrástrame a Marcadores)'" style="display:inline-block;padding:6px 12px;background:#163d2c;border:1px solid #36b37e;border-radius:4px;color:#a3f5d6;text-decoration:none;font-size:12px;font-weight:600">⚡ OpenMCP Stream Tap (Arrastrar a Marcadores o Clic para copiar)</a>
          </div>
        </section>

        <section class="settings-section" style="margin-top:14px">
          <h3>2. Enlace directo con tu <code>/mcp workspace</code> local</h3>
          <p class="settings-description">Si estás ejecutando <code>/mcp workspace</code> en tu equipo (por defecto en <code>http://127.0.0.1:3007</code>), puedes vincular esta interfaz en la nube con tu servidor local para controlar tus procesos locales y sesiones CDP desde aquí.</p>
          <div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap">
            <input id="openmcp-local-bridge-input" type="text" value="${currentLocal || 'http://127.0.0.1:3007'}" placeholder="http://127.0.0.1:3007" style="flex:1;min-width:220px;background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:4px;padding:6px 8px;font-size:12px">
            <button type="button" id="openmcp-local-bridge-save">Activar enlace local</button>
            <button type="button" id="openmcp-local-bridge-clear">Usar modo Cloud</button>
          </div>
          <p id="openmcp-local-bridge-status" class="settings-note" style="margin-top:6px">${currentLocal ? 'Enlace local configurado: ' + currentLocal : 'Modo actual: Cloud Serverless + Pool Multi-Agente activo.'}</p>
        </section>

        <section class="settings-section" style="margin-top:14px">
          <h3>3. Optimización CDP 2.0 (Anti-Throttling de pestañas en segundo plano)</h3>
          <p class="settings-note">Cuando uses instancias Chrome CDP locales, añade en la sesión CDP: <code>Emulation.setFocusEmulationEnabled({ enabled: true })</code> y <code>Page.setWebLifecycleState({ state: 'active' })</code> junto con <code>Network.enable</code> (<code>Network.eventSourceMessageReceived</code>) para evitar que Chrome congele las pestañas minimizadas.</p>
        </section>

        <div class="settings-footer" style="margin-top:16px"><button type="submit">Cerrar</button></div>
      </form>
    `;

    document.body.appendChild(dialog);

    dialog.querySelector('#openmcp-local-bridge-save')?.addEventListener('click', () => {
      const val = dialog.querySelector('#openmcp-local-bridge-input')?.value.trim() || '';
      try { localStorage.setItem(STORAGE_LOCAL_BRIDGE_KEY, val); } catch {}
      const st = dialog.querySelector('#openmcp-local-bridge-status');
      if (st) st.textContent = 'Enlace local guardado (' + val + '). Recargando conexión...';
      setTimeout(() => location.reload(), 600);
    });

    dialog.querySelector('#openmcp-local-bridge-clear')?.addEventListener('click', () => {
      try { localStorage.removeItem(STORAGE_LOCAL_BRIDGE_KEY); } catch {}
      const st = dialog.querySelector('#openmcp-local-bridge-status');
      if (st) st.textContent = 'Modo Cloud Serverless activado. Recargando...';
      setTimeout(() => location.reload(), 600);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectRelayConnectorDialog);
  } else {
    injectRelayConnectorDialog();
  }
})();
