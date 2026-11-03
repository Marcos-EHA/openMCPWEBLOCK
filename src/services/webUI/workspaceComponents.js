// workspaceComponents.js — Dynamic component registry for openMCPWEBLOCK workspace
// Components self-register and the shell renders them based on layout preferences.
// This enables: movable panels, custom layouts, dynamic loading, and a single HTML shell.

// ── Component Registry ──
const _components = new Map()
const _componentOrder = []
const _layoutConfig = JSON.parse(localStorage.getItem('workspace-layout-config') || 'null') || {
  theme: 'dark',
  viewMode: localStorage.getItem('workspace-view') || 'classic',
  panels: {} // panelId -> { visible, order, size, position }
}

function registerComponent(id, config) {
  // config: { title, icon, zone, render(container), onData?(data), priority?, resizable?, closable? }
  _components.set(id, {
    ...config,
    id,
    visible: _layoutConfig.panels[id]?.visible !== false,
    priority: config.priority || 50
  })
  _componentOrder.push(id)
  _componentOrder.sort((a, b) => (_components.get(a)?.priority || 50) - (_components.get(b)?.priority || 50))
}

function getComponent(id) { return _components.get(id) }
function getAllComponents() { return _componentOrder.map(id => _components.get(id)).filter(Boolean) }

function toggleComponentVisibility(id) {
  const comp = _components.get(id)
  if (!comp) return
  comp.visible = !comp.visible
  _layoutConfig.panels[id] = { ..._layoutConfig.panels[id], visible: comp.visible }
  localStorage.setItem('workspace-layout-config', JSON.stringify(_layoutConfig))
  const el = document.getElementById('component-' + id)
  if (el) el.style.display = comp.visible ? '' : 'none'
}

// ── Dynamic Section Injection ──
// Instead of hardcoded HTML, components create their DOM on demand
function renderComponentInto(id, container) {
  const comp = _components.get(id)
  if (!comp) return
  const wrapper = document.createElement('div')
  wrapper.id = 'component-' + id
  wrapper.className = 'workspace-component'
  wrapper.dataset.zone = comp.zone || 'main'
  wrapper.style.display = comp.visible ? '' : 'none'
  
  // Header with title, collapse, close
  const header = document.createElement('div')
  header.className = 'component-header'
  header.innerHTML = '<span class="component-icon">' + (comp.icon || '') + '</span>' +
    '<span class="component-title">' + (comp.title || id) + '</span>'
  
  if (comp.closable !== false) {
    const closeBtn = document.createElement('button')
    closeBtn.className = 'component-toggle'
    closeBtn.textContent = '\u00d7'
    closeBtn.title = 'Ocultar ' + (comp.title || id)
    closeBtn.onclick = () => toggleComponentVisibility(id)
    header.appendChild(closeBtn)
  }
  
  wrapper.appendChild(header)
  
  // Body
  const body = document.createElement('div')
  body.className = 'component-body'
  body.id = 'component-body-' + id
  comp.render(body)
  wrapper.appendChild(body)
  
  container.appendChild(wrapper)
  return wrapper
}

// ── Component Menu (shows available components to toggle) ──
function renderComponentMenu(container) {
  container.replaceChildren()
  for (const comp of getAllComponents()) {
    const item = document.createElement('label')
    item.className = 'component-menu-item'
    item.style.cssText = 'display:flex;align-items:center;gap:6px;padding:4px 8px;cursor:pointer;font-size:12px'
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = comp.visible
    cb.onchange = () => toggleComponentVisibility(comp.id)
    const label = document.createElement('span')
    label.textContent = (comp.icon || '') + ' ' + (comp.title || comp.id)
    item.append(cb, label)
    container.appendChild(item)
  }
}

// ── Layout persistence ──
function saveLayoutConfig() {
  localStorage.setItem('workspace-layout-config', JSON.stringify(_layoutConfig))
}

function getLayoutConfig() { return _layoutConfig }

function setViewMode(mode) {
  _layoutConfig.viewMode = mode
  saveLayoutConfig()
}
