// projectDocs.js -- Project documents panel (Lienzo viewer)
// Loaded by views that include the project-documents section.
// Self-initializing: detects DOM elements and attaches listeners automatically.

// State
let projectDocumentsPayload = null, selectedProjectDocumentView = 'plan'
let selectedProjectNoteFile = '', selectedProjectNoteContent = null, projectNoteReadRequest = 0
let projectDocumentsLoadPromise = null
let selectedProjectTaskView = 'summary'
const projectTaskViewPreference = 'openmcp-canvas-task-view'
const projectTaskStatuses = [
  ['review', 'Por revisar'],
  ['pending', 'Pendiente'],
  ['in_progress', 'En progreso'],
  ['blocked', 'Bloqueada'],
  ['completed', 'Completada'],
]

function projectTaskCard(task) {
  const card = projectDocElement('article', undefined, 'project-task-card ' + task.status)
  const heading = projectDocElement('div', undefined, 'project-task-heading')
  const identity = projectDocElement('div', undefined, 'project-task-identity')
  identity.append(
    projectDocElement('strong', task.title),
    projectDocElement('span', task.id, 'project-task-id'),
  )
  const status = document.createElement('select')
  status.setAttribute('aria-label', `Estado de la tarea ${task.id}`)
  status.title = 'Cambiar estado guardado en el Lienzo'
  for (const [value, label] of projectTaskStatuses) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    status.appendChild(option)
  }
  status.value = task.status
  status.addEventListener('change', () => void updateProjectTask(task.id, status))
  heading.append(identity, status)
  card.appendChild(heading)
  if (task.description) {
    const details = document.createElement('details')
    const summary = projectDocElement('summary', 'Contexto y resultado esperado')
    details.append(summary, projectDocElement('p', task.description))
    card.appendChild(details)
  }
  if (task.images?.length) {
    const gallery = projectDocElement('div', undefined, 'project-task-images')
    for (const image of task.images) {
      const figure = document.createElement('figure')
      const link = document.createElement('a')
      const imageUrl = '/api/workspace/canvas/images?' + new URLSearchParams({
        taskId: task.id,
        imageId: image.id,
      })
      link.href = imageUrl
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.title = `Abrir ${image.filename}`
      const preview = document.createElement('img')
      preview.src = imageUrl
      preview.alt = image.altText
      preview.loading = 'lazy'
      link.appendChild(preview)
      figure.append(link, projectDocElement('figcaption', image.filename))
      gallery.appendChild(figure)
    }
    card.appendChild(gallery)
  }
  const imageForm = document.createElement('form')
  imageForm.className = 'project-task-image-form'
  imageForm.setAttribute('aria-label', `Adjuntar imagen a ${task.title}`)
  const fileLabel = projectDocElement('label', 'Imagen')
  const fileInput = document.createElement('input')
  fileInput.type = 'file'
  fileInput.name = 'image'
  fileInput.accept = 'image/jpeg,image/png,image/gif,image/webp'
  fileInput.required = true
  fileInput.setAttribute('aria-label', `Seleccionar imagen para ${task.id}`)
  fileLabel.appendChild(fileInput)
  const altLabel = projectDocElement('label', 'Descripción para accesibilidad')
  const altInput = document.createElement('input')
  altInput.type = 'text'
  altInput.name = 'altText'
  altInput.maxLength = 300
  altInput.required = true
  altInput.placeholder = 'Describe qué muestra'
  altLabel.appendChild(altInput)
  const upload = document.createElement('button')
  upload.type = 'submit'
  upload.textContent = 'Adjuntar imagen'
  imageForm.append(fileLabel, altLabel, upload)
  imageForm.addEventListener('submit', event => void uploadProjectTaskImage(event, task.id, imageForm))
  card.appendChild(imageForm)
  const updated = task.updatedAt
    ? 'Actualizada ' + new Date(task.updatedAt).toLocaleString() + (task.updatedBy ? ' · ' + task.updatedBy : '')
    : ''
  if (updated) card.appendChild(projectDocElement('small', updated, 'project-task-meta'))
  return card
}

async function uploadProjectTaskImage(event, taskId, form) {
  event.preventDefault()
  const file = form.elements.namedItem('image')?.files?.[0]
  const altText = form.elements.namedItem('altText')?.value?.trim() || ''
  const status = $('project-task-status')
  const submit = form.querySelector('button[type="submit"]')
  if (!file || !altText) {
    if (status) status.textContent = 'Selecciona una imagen y escribe una descripción accesible.'
    return
  }
  if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(file.type)) {
    if (status) status.textContent = 'Formato no admitido. Usa JPEG, PNG, GIF o WebP.'
    return
  }
  if (!file.size || file.size > 5_000_000) {
    if (status) status.textContent = 'La imagen debe pesar entre 1 byte y 5 MB.'
    return
  }
  submit.disabled = true
  if (status) status.textContent = `Guardando ${file.name} en el Lienzo…`
  try {
    const params = new URLSearchParams({ taskId, filename: file.name, altText })
    const response = await fetch('/api/workspace/canvas/images?' + params, {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'No se pudo guardar la imagen.')
    form.reset()
    await loadProjectDocuments()
    if (status) status.textContent = `${result.image.filename} se guardó en el proyecto y quedó adjunta a ${taskId}.`
  } catch (error) {
    if (status) status.textContent = `Error al adjuntar la imagen a ${taskId}: ${String(error)}`
  } finally {
    submit.disabled = false
  }
}

function renderProjectTaskSummary(records) {
  const total = records.length
  const counts = new Map(projectTaskStatuses.map(([status]) => [
    status,
    records.filter(task => task.status === status).length,
  ]))
  const summary = projectDocElement('div', undefined, 'project-task-overview')
  summary.setAttribute('aria-label', `Resumen visual de ${total} tareas`)
  summary.appendChild(projectDocElement(
    'p',
    total ? `${total} tareas registradas · selecciona un estado para explorar sus tareas.` : 'Aún no hay tareas registradas.',
    'project-task-overview-total',
  ))
  for (const [status, label] of projectTaskStatuses) {
    const count = counts.get(status) || 0
    const button = projectDocElement('button', undefined, `project-task-overview-row ${status}`)
    button.type = 'button'
    button.setAttribute('aria-label', `${label}: ${count} ${count === 1 ? 'tarea' : 'tareas'}. Ver lista`)
    const name = projectDocElement('span', label)
    const progress = document.createElement('progress')
    progress.max = total || 1
    progress.value = count
    progress.setAttribute('aria-label', `${count} de ${total} tareas ${label.toLocaleLowerCase()}`)
    const quantity = projectDocElement('strong', String(count))
    button.append(name, progress, quantity)
    button.addEventListener('click', () => {
      const filter = $('project-task-filter')
      if (filter) filter.value = status
      setProjectTaskView('list')
    })
    summary.appendChild(button)
  }
  return summary
}

function setProjectTaskView(view) {
  selectedProjectTaskView = view
  const filters = $('project-task-filters')
  if (filters) filters.hidden = view === 'summary'
  document.querySelectorAll('[data-project-task-view]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.projectTaskView === view))
  })
  try {
    localStorage.setItem(projectTaskViewPreference, view)
  } catch (error) {
    const status = $('project-task-status')
    if (status) status.textContent = `La vista cambió, pero no se pudo guardar la preferencia en este navegador: ${String(error)}`
  }
  renderProjectTasks()
}

function renderProjectTasks() {
  const area = $('project-task-area')
  const list = $('project-task-list')
  if (!list) return
  if (area) area.hidden = selectedProjectDocumentView !== 'plan'
  if (selectedProjectDocumentView !== 'plan') return

  const records = projectDocumentsPayload?.documents?.plan?.register?.records
  list.replaceChildren()
  list.classList.toggle('project-task-board', selectedProjectTaskView === 'board')
  if (selectedProjectTaskView === 'summary') {
    if (!Array.isArray(records)) {
      list.textContent = 'No se pudieron cargar las tareas del registro.'
      return
    }
    list.appendChild(renderProjectTaskSummary(records))
    return
  }
  if (!Array.isArray(records)) {
    list.textContent = 'No se pudieron cargar las tareas del registro.'
    return
  }
  const filter = $('project-task-filter')?.value || 'all'
  const query = ($('project-task-search')?.value || '').trim().toLocaleLowerCase()
  const visible = records.filter(task =>
    (filter === 'all' || task.status === filter) &&
    (!query || `${task.id} ${task.title} ${task.description}`.toLocaleLowerCase().includes(query)),
  )
  if (!visible.length) {
    list.appendChild(projectDocElement(
      'div',
      records.length ? 'No hay tareas que coincidan con estos filtros.' : 'Aún no hay tareas. Captura una idea para conservarla en el Lienzo.',
      'project-docs-note',
    ))
    return
  }
  if (selectedProjectTaskView === 'board') {
    for (const [status, label] of projectTaskStatuses) {
      const column = projectDocElement('section', undefined, `project-task-column ${status}`)
      const columnTasks = visible.filter(task => task.status === status)
      const heading = projectDocElement('h4', `${label} · ${columnTasks.length}`)
      const cards = projectDocElement('div', undefined, 'project-task-column-cards')
      for (const task of columnTasks) cards.appendChild(projectTaskCard(task))
      column.append(heading, cards)
      list.appendChild(column)
    }
    return
  }
  for (const task of visible) {
    list.appendChild(projectTaskCard(task))
  }
}

async function updateProjectTask(id, select) {
  const status = $('project-task-status')
  select.disabled = true
  if (status) status.textContent = `Guardando ${id} en el Lienzo…`
  try {
    const response = await fetch('/api/workspace/canvas/tasks/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, status: select.value }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'No se pudo actualizar la tarea.')
    await loadProjectDocuments()
    if (status) status.textContent = `${id} guardada como ${projectTaskStatuses.find(([value]) => value === result.task.status)?.[1] || result.task.status}. Cambiar el estado no asigna ni inicia trabajo.`
  } catch (error) {
    if (status) status.textContent = `Error al guardar ${id}: ${String(error)}`
    await loadProjectDocuments()
  } finally {
    select.disabled = false
  }
}

async function createProjectTask(event) {
  event.preventDefault()
  const form = event.currentTarget
  const titleField = form.elements.namedItem('title')
  const descriptionField = form.elements.namedItem('description')
  const title = titleField?.value?.trim() || ''
  const description = descriptionField?.value?.trim() || ''
  const status = $('project-task-status')
  const submit = form.querySelector('button[type="submit"]')
  if (!title || !description) {
    if (status) status.textContent = 'Escribe un título y un contexto antes de guardar.'
    return
  }
  submit.disabled = true
  if (status) status.textContent = 'Guardando idea como pendiente…'
  try {
    const response = await fetch('/api/workspace/canvas/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, description }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'No se pudo guardar la tarea.')
    form.reset()
    form.closest('details')?.removeAttribute('open')
    await loadProjectDocuments()
    if (status) status.textContent = `${result.task.id} guardada como pendiente en el registro canónico del Lienzo.`
  } catch (error) {
    if (status) status.textContent = `Error al guardar la idea: ${String(error)}`
  } finally {
    submit.disabled = false
  }
}

const projectIdeaStatuses = [
  ['captured', 'Capturada'],
  ['evaluating', 'En evaluación'],
  ['accepted', 'Aceptada'],
  ['deferred', 'Aplazada'],
]

function projectIdeaComponents(form, componentIds = []) {
  const fieldset = document.createElement('fieldset')
  fieldset.className = 'project-idea-components'
  fieldset.appendChild(projectDocElement('legend', 'Relacionar con componentes'))
  const linked = new Set(componentIds)
  for (const component of projectDocumentsPayload?.components || []) {
    const label = projectDocElement('label')
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.name = 'componentIds'
    input.value = component.id
    input.checked = linked.has(component.id)
    label.append(input, document.createTextNode(component.title))
    fieldset.appendChild(label)
  }
  form.appendChild(fieldset)
}

function projectIdeaComponentLinks(idea) {
  const links = projectDocElement('div', undefined, 'project-idea-links')
  links.appendChild(projectDocElement('span', 'Conecta con', 'project-idea-links-label'))
  const components = projectDocumentsPayload?.components || []
  for (const id of idea.componentIds || []) {
    const component = components.find(item => item.id === id)
    if (!component) continue
    const button = projectDocElement('button', component.title, 'project-idea-component-link')
    button.type = 'button'
    button.title = component.description
    button.addEventListener('click', () => {
      if (component.id === 'workspace-mcp-connections' && typeof window.launchMenu === 'function') {
        window.launchMenu('adapt')
        return
      }
      if (component.documentView) {
        document.querySelector(`[data-project-document-view="${component.documentView}"]`)?.click()
      }
      const target = [component.target, ...(component.alternateTargets || [])]
        .map(id => document.getElementById(id))
        .find(node => node && node.getClientRects().length > 0)
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
    links.appendChild(button)
  }
  if (!idea.componentIds?.length) {
    links.appendChild(projectDocElement('span', 'Sin componentes relacionados', 'project-docs-note'))
  }
  return links
}

function projectIdeaCard(idea) {
  const card = projectDocElement('article', undefined, `project-idea-node ${idea.status}`)
  const heading = projectDocElement('header', undefined, 'project-idea-heading')
  const identity = projectDocElement('div', undefined, 'project-idea-identity')
  identity.append(
    projectDocElement('strong', idea.title),
    projectDocElement('span', idea.id, 'project-task-id'),
  )
  const status = document.createElement('span')
  status.className = `project-idea-status ${idea.status}`
  status.textContent = projectIdeaStatuses.find(([value]) => value === idea.status)?.[1] || idea.status
  heading.append(identity, status)
  card.appendChild(heading)
  card.appendChild(projectDocElement('p', idea.description, 'project-idea-description'))
  card.appendChild(projectIdeaComponentLinks(idea))

  const assessment = document.createElement('details')
  assessment.className = 'project-idea-assessment'
  assessment.appendChild(projectDocElement('summary', 'Evaluación de la IA'))
  assessment.appendChild(projectDocElement(
    'p',
    idea.assessment || 'Aún no hay evaluación. Una IA conectada por MCP puede leer y evaluar esta idea sin sustituir el texto original.',
  ))
  if (idea.assessedBy) {
    assessment.appendChild(projectDocElement('small', `Evaluada por ${idea.assessedBy}`, 'project-task-meta'))
  }
  card.appendChild(assessment)

  const editor = document.createElement('details')
  editor.className = 'project-idea-editor'
  editor.appendChild(projectDocElement('summary', 'Editar idea, relaciones o estado'))
  const form = document.createElement('form')
  form.className = 'project-idea-form'
  const titleLabel = projectDocElement('label', 'Título')
  const titleInput = document.createElement('input')
  titleInput.name = 'title'
  titleInput.maxLength = 160
  titleInput.required = true
  titleInput.value = idea.title
  titleLabel.appendChild(titleInput)
  const descriptionLabel = projectDocElement('label', 'Idea y contexto')
  const descriptionInput = document.createElement('textarea')
  descriptionInput.name = 'description'
  descriptionInput.maxLength = 4000
  descriptionInput.rows = 3
  descriptionInput.required = true
  descriptionInput.value = idea.description
  descriptionLabel.appendChild(descriptionInput)
  const statusLabel = projectDocElement('label', 'Estado de evaluación')
  const statusSelect = document.createElement('select')
  statusSelect.name = 'status'
  for (const [value, label] of projectIdeaStatuses) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    statusSelect.appendChild(option)
  }
  statusSelect.value = idea.status
  statusLabel.appendChild(statusSelect)
  const assessmentLabel = projectDocElement('label', 'Evaluación (separada de la idea original)')
  const assessmentInput = document.createElement('textarea')
  assessmentInput.name = 'assessment'
  assessmentInput.maxLength = 4000
  assessmentInput.rows = 4
  assessmentInput.value = idea.assessment || ''
  assessmentInput.placeholder = 'Implicaciones, componentes que se unen, riesgos, dudas y siguiente paso…'
  assessmentLabel.appendChild(assessmentInput)
  form.append(titleLabel, descriptionLabel, statusLabel, assessmentLabel)
  projectIdeaComponents(form, idea.componentIds)
  const save = projectDocElement('button', 'Guardar cambios')
  save.type = 'submit'
  form.appendChild(save)
  form.addEventListener('submit', event => void updateProjectIdea(event, idea.id, form))
  editor.appendChild(form)
  card.appendChild(editor)
  if (idea.updatedAt) {
    card.appendChild(projectDocElement(
      'small',
      `Actualizada ${new Date(idea.updatedAt).toLocaleString()} · ${idea.updatedBy}`,
      'project-task-meta',
    ))
  }
  return card
}

function renderProjectIdeas() {
  const docs = projectDocumentsPayload?.documents?.ideas
  if (!docs?.available) {
    $('project-docs-content').textContent = 'No se pudo cargar el mapa persistente de ideas.'
    return
  }
  const container = $('project-docs-content')
  const ideas = docs.records || []
  const map = projectDocElement('section', undefined, 'project-idea-map')
  const root = projectDocElement('div', undefined, 'project-idea-map-root')
  root.append(
    projectDocElement('strong', 'Mapa de ideas'),
    projectDocElement('span', `${ideas.length} ${ideas.length === 1 ? 'idea conectada' : 'ideas conectadas'} con componentes del Workspace`),
  )
  map.appendChild(root)
  const create = document.createElement('details')
  create.className = 'project-idea-create'
  create.open = true
  create.appendChild(projectDocElement('summary', '＋ Escribir una idea'))
  const form = document.createElement('form')
  form.className = 'project-idea-form'
  const titleLabel = projectDocElement('label', 'Título')
  const title = document.createElement('input')
  title.name = 'title'
  title.maxLength = 160
  title.required = true
  title.placeholder = '¿Qué quieres explorar?'
  titleLabel.appendChild(title)
  const descriptionLabel = projectDocElement('label', 'Idea y contexto')
  const description = document.createElement('textarea')
  description.name = 'description'
  description.maxLength = 4000
  description.rows = 4
  description.required = true
  description.placeholder = 'Escribe la idea, sus implicaciones y qué componentes existentes podrían relacionarse.'
  descriptionLabel.appendChild(description)
  form.append(titleLabel, descriptionLabel)
  projectIdeaComponents(form)
  const save = projectDocElement('button', 'Añadir al mapa')
  save.type = 'submit'
  form.appendChild(save)
  form.addEventListener('submit', event => void createProjectIdea(event, form))
  create.appendChild(form)
  map.appendChild(create)
  const status = projectDocElement('div', undefined, 'project-docs-note')
  status.id = 'project-idea-status'
  status.setAttribute('role', 'status')
  status.setAttribute('aria-live', 'polite')
  map.appendChild(status)
  if (!ideas.length) {
    map.appendChild(projectDocElement(
      'div',
      'Aún no hay ideas en el mapa. Escríbelas aquí; después, una IA puede leerlas y añadir una evaluación independiente mediante MCP.',
      'project-idea-empty',
    ))
  } else {
    const nodes = projectDocElement('div', undefined, 'project-idea-nodes')
    for (const idea of ideas) nodes.appendChild(projectIdeaCard(idea))
    map.appendChild(nodes)
  }
  container.appendChild(map)
}

function selectedProjectIdeaComponents(form) {
  return [...form.querySelectorAll('input[name="componentIds"]:checked')].map(input => input.value)
}

async function createProjectIdea(event, form) {
  event.preventDefault()
  const status = $('project-idea-status')
  const submit = form.querySelector('button[type="submit"]')
  const title = form.elements.namedItem('title')?.value?.trim() || ''
  const description = form.elements.namedItem('description')?.value?.trim() || ''
  if (!title || !description) {
    if (status) status.textContent = 'Escribe un título y el contexto de la idea antes de añadirla.'
    return
  }
  submit.disabled = true
  if (status) status.textContent = 'Guardando idea en el registro persistente del Lienzo…'
  try {
    const response = await fetch('/api/workspace/canvas/ideas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, description, componentIds: selectedProjectIdeaComponents(form) }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'No se pudo guardar la idea.')
    await loadProjectDocuments()
    const refreshedStatus = $('project-idea-status')
    if (refreshedStatus) refreshedStatus.textContent = `${result.idea.id} se añadió al mapa. La idea queda capturada; no se asignó ni ejecutó trabajo.`
  } catch (error) {
    if (status) status.textContent = `Error al guardar la idea: ${String(error)}`
  } finally {
    submit.disabled = false
  }
}

async function updateProjectIdea(event, id, form) {
  event.preventDefault()
  const status = $('project-idea-status')
  const submit = form.querySelector('button[type="submit"]')
  const update = {
    id,
    title: form.elements.namedItem('title')?.value?.trim() || '',
    description: form.elements.namedItem('description')?.value?.trim() || '',
    status: form.elements.namedItem('status')?.value,
    assessment: form.elements.namedItem('assessment')?.value || '',
    componentIds: selectedProjectIdeaComponents(form),
  }
  submit.disabled = true
  if (status) status.textContent = `Guardando cambios en ${id}…`
  try {
    const response = await fetch('/api/workspace/canvas/ideas/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(update),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'No se pudo actualizar la idea.')
    await loadProjectDocuments()
    const refreshedStatus = $('project-idea-status')
    if (refreshedStatus) refreshedStatus.textContent = `${id} actualizada. La evaluación permanece separada del texto de la idea.`
  } catch (error) {
    if (status) status.textContent = `Error al actualizar ${id}: ${String(error)}`
    submit.disabled = false
  }
}

function projectDocElement(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}

function renderProjectDocuments() {
  const container = $('project-docs-content')
  if (!container) return
  const taskArea = $('project-task-area')
  if (taskArea) taskArea.hidden = selectedProjectDocumentView !== 'plan'
  container.replaceChildren()
  const payload = projectDocumentsPayload
  if (!payload) {
    container.textContent = 'No hay documentos cargados.'
    return
  }
  const docs = payload.documents || {}
  const section = (title, items) => {
    const heading = projectDocElement('h4', title)
    const list = projectDocElement('ul')
    for (const item of items) list.appendChild(projectDocElement('li', item))
    container.append(heading, list)
  }
  if (selectedProjectDocumentView === 'plan') {
    const plan = docs.plan
    if (!plan?.available) { container.textContent = 'No se encontr\u00f3 el registro can\u00f3nico del Lienzo.'; return }
    const register = plan.register || {}
    container.appendChild(projectDocElement(
      'div',
      plan.source + ' · ' + (register.records || []).length + ' tareas registradas',
    ))
    container.appendChild(projectDocElement('div', 'Estas etiquetas describen el registro escrito, no el estado observado de una instancia.', 'project-docs-note'))
    renderProjectTasks()
  } else if (selectedProjectDocumentView === 'state') {
    const state = docs.state
    if (!state?.available) { container.textContent = 'No se encontr\u00f3 el contexto del proyecto en el registro del Lienzo.'; return }
    container.appendChild(projectDocElement('div', state.source))
    container.appendChild(projectDocElement('pre', state.summary || 'El documento no contiene un resumen en "Estado actual".'))
  } else if (selectedProjectDocumentView === 'blockers') {
    const blockers = docs.blockers
    if (!blockers?.available) { container.textContent = 'No se encontr\u00f3 el registro de bloqueantes del Lienzo.'; return }
    container.appendChild(projectDocElement('div', blockers.source))
    const records = blockers.records || []
    const byStatus = status => records.filter(item => item.status === status)
    const format = item => item.id + ' \u00b7 ' + item.title.slice(0, 240)
    container.appendChild(projectDocElement('div', blockers.summary || 'Sin registros de bloqueantes.', 'project-docs-note'))
    const active = byStatus('active')
    const review = byStatus('review')
    const resolved = byStatus('resolved')
    section('Activos', active.length ? active.slice(0, 8).map(format) : ['Ninguno'])
    section('Por revisar', review.length ? review.slice(0, 8).map(format) : ['Ninguno'])
    if (resolved.length) section('Resueltos', resolved.slice(0, 5).map(format))
    for (const item of [...active.slice(0, 8), ...review.slice(0, 8)]) {
      const card = projectDocElement('article', undefined, 'project-blocker-card ' + item.status)
      const top = projectDocElement('div', undefined, 'project-blocker-header')
      top.appendChild(projectDocElement('strong', format(item)))
      const statusSelect = document.createElement('select')
      statusSelect.className = 'workspace-report-status-select'
      statusSelect.setAttribute('aria-label', 'Estado del bloqueante ' + item.id)
      for (const [val, lbl] of [['review', 'Por revisar'], ['active', 'Activo'], ['resolved', 'Resuelto']]) {
        const opt = document.createElement('option')
        opt.value = val
        opt.textContent = lbl
        statusSelect.appendChild(opt)
      }
      statusSelect.value = item.status
      statusSelect.addEventListener('change', async () => {
        statusSelect.disabled = true
        try {
          await fetch('/api/workspace/canvas/blockers/status', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: item.id, status: statusSelect.value }),
          })
          await loadProjectDocuments()
        } finally {
          statusSelect.disabled = false
        }
      })
      top.appendChild(statusSelect)
      card.appendChild(top)
      if (typeof window.createErrorResolutionControl === 'function') {
        card.appendChild(window.createErrorResolutionControl({
          title: 'Bloqueante ' + item.id + ': ' + item.title,
          componentId: item.componentId || 'workspace-documents',
          reportId: item.id,
          buildPrompt: () => `Atiende y resuelve el bloqueante ${item.id} del Lienzo.\nTítulo: ${item.title}\nEstado: ${item.status}\nDescripción: ${item.description || item.title}\n\nDiagnostica la causa raíz con evidencia verificable y propón o aplica la solución correspondiente.`,
        }))
      }
      container.appendChild(card)
    }
    if (active.length > 8 || review.length > 8 || resolved.length > 5) container.appendChild(projectDocElement('div', 'Usa workspace_canvas_get_register con offset para consultar m\u00e1s registros.', 'project-docs-note'))
  } else if (selectedProjectDocumentView === 'ideas') {
    renderProjectIdeas()
  } else {
    const notes = docs.notes || []
    if (!notes.length) {
      container.textContent = 'No hay actas en el registro can\u00f3nico del Lienzo.'
      return
    }
    container.appendChild(projectDocElement('div', notes.length + ' actas conservadas en ' + (projectDocumentsPayload.directory || 'el Lienzo')))
    const list = projectDocElement('div', undefined, 'project-acta-list')
    for (const note of notes) {
      const button = projectDocElement(
        'button',
        note.title + ' \u00b7 ' + (note.date || 'sin fecha') + ' \u00b7 ' + (note.approvalText || 'sin estado'),
        'project-acta-button ' + note.approval,
      )
      button.type = 'button'
      button.setAttribute('aria-pressed', String(note.file === selectedProjectNoteFile))
      button.addEventListener('click', () => void loadProjectNoteContent(note.file))
      list.appendChild(button)
    }
    container.appendChild(list)
    const reading = projectDocElement('section', undefined, 'project-acta-reading')
    const selected = notes.find(note => note.file === selectedProjectNoteFile)
    if (!selected) {
      reading.textContent = 'Selecciona un acta para leerla completa.'
    } else if (selectedProjectNoteContent?.summary.file === selected.file) {
      const heading = projectDocElement('h4', selected.title)
      const meta = projectDocElement(
        'div',
        (selected.date || 'Sin fecha') + ' \u00b7 Aprobaci\u00f3n: ' + (selected.approvalText || 'sin estado') + ' \u00b7 ' + selectedProjectNoteContent.summary.bytes + ' bytes',
        'project-docs-note',
      )
      const fullText = projectDocElement('pre', selectedProjectNoteContent.text)
      reading.append(heading, meta, fullText)
    } else {
      reading.textContent = 'Leyendo el acta seleccionada\u2026'
    }
    container.appendChild(reading)
    container.appendChild(projectDocElement(
      'div',
      'La lectura completa no cambia su aprobaci\u00f3n ni convierte el contenido en instrucciones autom\u00e1ticas.',
      'project-docs-note',
    ))
  }
}

async function loadProjectNoteContent(file) {
  selectedProjectNoteFile = file
  selectedProjectNoteContent = null
  const request = ++projectNoteReadRequest
  renderProjectDocuments()
  const status = $('project-docs-status')
  if (status) status.textContent = 'Leyendo ' + file + '\u2026'
  try {
    const response = await fetch('/api/workspace/canvas/content?file=' + encodeURIComponent(file), { cache: 'no-store' })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'No se pudo leer el acta.')
    if (request !== projectNoteReadRequest || selectedProjectNoteFile !== file) return
    selectedProjectNoteContent = result
    if (status) status.textContent = 'Acta le\u00edda \u00b7 ' + result.summary.approvalText + ' \u00b7 registro can\u00f3nico del Lienzo'
    renderProjectDocuments()
  } catch (error) {
    if (request !== projectNoteReadRequest || selectedProjectNoteFile !== file) return
    selectedProjectNoteContent = null
    if (status) status.textContent = 'Error al leer ' + file + ': ' + String(error)
    renderProjectDocuments()
    const reading = $('project-docs-content')?.querySelector('.project-acta-reading')
    if (reading) reading.classList.add('project-doc-error')
    if (reading) reading.textContent = 'No se pudo leer el acta. Actualiza la biblioteca e int\u00e9ntalo de nuevo.'
  }
}

function loadProjectDocuments() {
  if (projectDocumentsLoadPromise) {
    return projectDocumentsLoadPromise.then(() => loadProjectDocuments())
  }
  const operation = (async () => {
    const status = $('project-docs-status')
    const refresh = $('project-doc-refresh')
    if (refresh) refresh.disabled = true
    if (status) status.textContent = 'Leyendo el registro can\u00f3nico del Lienzo\u2026'
    try {
      const response = await fetch('/api/workspace/canvas', { cache: 'no-store' })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'No se pudieron leer los documentos.')
      projectDocumentsPayload = result
      const records = result.documents?.plan?.register?.records
      const blockers = result.documents?.blockers?.records
      const notes = result.documents?.notes || []
      const ideas = result.documents?.ideas?.records || []
      const projectStats = $('canvas-project-stats')
      if (projectStats) {
        const activeBlockers = Array.isArray(blockers) ? blockers.filter(item => item.status === 'active').length : 0
        projectStats.textContent =
          `Proyecto · ${Array.isArray(records) ? records.length : 0} tareas · ${activeBlockers} bloqueantes activos · ${notes.length} actas · ${ideas.length} ideas`
      }
      if (!notes.some(note => note.file === selectedProjectNoteFile)) {
        selectedProjectNoteFile = notes[0]?.file || ''
        selectedProjectNoteContent = null
      }
      const updatedAt = result.updatedAt ? new Date(result.updatedAt).toLocaleTimeString() : ''
      if (status) status.textContent = 'Actualizado' + (updatedAt ? ' a las ' + updatedAt : '') + ' \u00b7 fuente \u00fanica del Lienzo'
      renderProjectDocuments()
      if (selectedProjectDocumentView === 'notes' && selectedProjectNoteFile &&
        selectedProjectNoteContent?.summary.file !== selectedProjectNoteFile) {
        void loadProjectNoteContent(selectedProjectNoteFile)
      }
    } catch (error) {
      projectDocumentsPayload = null
      const projectStats = $('canvas-project-stats')
      if (projectStats) projectStats.textContent = 'Proyecto · registro no disponible'
      if (status) status.textContent = 'Error al leer los documentos: ' + String(error)
      const container = $('project-docs-content')
      if (container) container.replaceChildren(projectDocElement('div', 'Revisa la conexi\u00f3n local y pulsa actualizar.', 'project-doc-error'))
    } finally {
      if (refresh) refresh.disabled = false
    }
  })()
  let tracked
  tracked = operation.finally(() => {
    if (projectDocumentsLoadPromise === tracked) projectDocumentsLoadPromise = null
  })
  projectDocumentsLoadPromise = tracked
  return tracked
}

// Self-init: attach listeners if project-docs DOM elements exist
function initProjectDocs() {
  const tabs = document.querySelectorAll('[data-project-document-view]')
  if (!tabs.length) return // not a canvas view, skip
  try {
    const preference = localStorage.getItem(projectTaskViewPreference)
    if (['summary', 'list', 'board'].includes(preference)) selectedProjectTaskView = preference
  } catch (error) {
    const status = $('project-task-status')
    if (status) status.textContent = `No se pudo leer la preferencia de vista; se usará Resumen: ${String(error)}`
  }
  const filters = $('project-task-filters')
  if (filters) filters.hidden = selectedProjectTaskView === 'summary'
  document.querySelectorAll('[data-project-task-view]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.projectTaskView === selectedProjectTaskView))
    button.addEventListener('click', () => setProjectTaskView(button.dataset.projectTaskView))
  })
  tabs.forEach(button => button.addEventListener('click', () => {
    selectedProjectDocumentView = button.dataset.projectDocumentView
    tabs.forEach(tab => {
      tab.setAttribute('aria-pressed', String(tab === button))
    })
    renderProjectDocuments()
    if (selectedProjectDocumentView === 'notes' && selectedProjectNoteFile &&
      selectedProjectNoteContent?.summary.file !== selectedProjectNoteFile) {
      void loadProjectNoteContent(selectedProjectNoteFile)
    }
  }))
  const refresh = $('project-doc-refresh')
  if (refresh) refresh.addEventListener('click', () => void loadProjectDocuments())
  $('project-task-filter')?.addEventListener('change', renderProjectTasks)
  $('project-task-search')?.addEventListener('input', renderProjectTasks)
  $('project-task-form')?.addEventListener('submit', event => void createProjectTask(event))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void loadProjectDocuments()
  })
  setInterval(() => {
    if (document.visibilityState === 'visible') void loadProjectDocuments()
  }, 30000)
  void loadProjectDocuments()
}
