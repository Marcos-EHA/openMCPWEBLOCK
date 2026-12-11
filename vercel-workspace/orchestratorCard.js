(() => {
  'use strict';

  const coordinatorRole = role => role === 'primary' || /^orchestrator-\d+$/.test(role || '');

  function deriveCoordinatorRelayState(brain, agents) {
    if (brain !== 'web') return { visible: false };

    const candidates = (Array.isArray(agents) ? agents : [])
      .filter(agent => coordinatorRole(agent.role))
      .sort((left, right) => {
        const readyDifference = Number(right.status === 'ready') - Number(left.status === 'ready');
        if (readyDifference) return readyDifference;
        return Number(right.role === 'primary') - Number(left.role === 'primary');
      });
    const agent = candidates[0];

    if (!agent) {
      return {
        visible: true,
        label: 'Coordinador Web · Relay no registrado',
        detail: 'No hay una instancia Relay coordinadora activa en este Workspace. El estado cambiará cuando un lanzamiento quede registrado.',
        tone: 'off',
      };
    }

    const platform = agent.platformId || 'plataforma Web';
    const identity = `${platform}${agent.debugPort ? ` · puerto ${agent.debugPort}` : ''}`;
    if (agent.status === 'ready' && agent.cdpAlive === false) {
      return {
        visible: true,
        label: 'Relay coordinador · sin conexión',
        detail: `${identity} · el navegador ya no responde por CDP. La disponibilidad de la conversación no se puede confirmar.`,
        tone: 'err',
      };
    }
    if (agent.status === 'ready') {
      if (agent.sessionMode === 'clean') {
        return {
          visible: true,
          label: 'Relay coordinador listo · perfil invitado',
          detail: `${identity} · perfil Clean sin sesión importada. No se espera una conversación anterior de la cuenta; inicia el chat desde la tarjeta de esta instancia Relay.`,
          tone: 'ok',
        };
      }
      return {
        visible: true,
        label: 'Relay coordinador listo',
        detail: `${identity} · la instancia está disponible. El estado del Relay no confirma por sí solo que exista una conversación de plataforma.`,
        tone: 'ok',
      };
    }

    if (agent.status === 'stopped' || agent.status === 'removed') {
      return {
        visible: true,
        label: 'Relay coordinador detenido',
        detail: `${identity} · inicia o reinicia el Relay desde su tarjeta de instancia.`,
        tone: 'off',
      };
    }
    if (agent.status === 'error' || agent.status === 'lost') {
      return {
        visible: true,
        label: 'Relay coordinador · requiere atención',
        detail: `${identity} · estado: ${agent.status}. Revisa los logs de lanzamiento y la tarjeta de instancia.`,
        tone: 'err',
      };
    }

    return {
      visible: true,
      label: 'Relay coordinador · preparando',
      detail: `${identity} · estado: ${agent.status || 'inicializando'}. La conversación todavía no está disponible.`,
      tone: 'busy',
    };
  }

  function renderCoordinatorRelayState(panel, brain, agents) {
    const summary = panel.querySelector('[data-orchestrator-relay-summary]');
    if (!summary) return null;
    const state = deriveCoordinatorRelayState(brain, agents);
    summary.hidden = !state.visible;
    if (!state.visible) return state;

    summary.dataset.status = state.tone;
    summary.querySelector('[data-orchestrator-relay-label]').textContent = state.label;
    summary.querySelector('[data-orchestrator-relay-detail]').textContent = state.detail;
    return state;
  }

  function renderCoordinatorComposer(panel, brain, agents) {
    const form = panel.querySelector('[data-web-coordinator-form]');
    if (!form) return { visible: false, enabled: false };
    const input = form.querySelector('[data-web-coordinator-input]');
    const button = form.querySelector('[data-web-coordinator-send]');
    const status = form.querySelector('[data-web-coordinator-chat-status]');
    const visible = brain === 'web';
    form.hidden = !visible;
    if (!visible) return { visible, enabled: false };

    const coordinator = (Array.isArray(agents) ? agents : [])
      .filter(agent => coordinatorRole(agent.role))
      .sort((left, right) => {
        const readyDifference = Number(right.status === 'ready' && right.cdpAlive !== false) -
          Number(left.status === 'ready' && left.cdpAlive !== false);
        if (readyDifference) return readyDifference;
        return Number(right.role === 'primary') - Number(left.role === 'primary');
      })[0];
    const enabled = coordinator?.status === 'ready' && coordinator.cdpAlive !== false;
    if (input) input.disabled = !enabled;
    if (button) button.disabled = !enabled;
    if (status) {
      status.textContent = enabled
        ? 'Relay conectado. Escribe una tarea; se enviará al coordinador y al pool configurado.'
        : coordinator
          ? `No se puede enviar: el coordinador está ${coordinator.cdpAlive === false ? 'sin conexión (CDP)' : coordinator.status}. Pulsa «Iniciar coordinador» para recuperarlo.`
          : 'No hay un Relay coordinador disponible. Pulsa «Iniciar coordinador» antes de enviar tareas.';
    }
    return { visible, enabled, agentId: coordinator?.agentId };
  }

  window.workspaceOrchestratorCard = {
    deriveCoordinatorRelayState,
    renderCoordinatorComposer,
    renderCoordinatorRelayState,
  };
})();
