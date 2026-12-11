import type { Root } from 'react-dom/client';
import { BaseAdapterPlugin } from './base.adapter';
import type { AdapterCapability, PluginContext } from '../plugin-types';
import { insertTextIntoArenaEditor } from './arena.adapter.editor';
import {
  describeArenaInputCandidates,
  findArenaInput,
  findArenaInsertionPoint,
  findArenaSendButton,
  findArenaStopButton,
  isArenaTextarea,
  isEditableArenaInput,
  isSupportedArenaPath,
  waitForArenaInput,
} from './arena.adapter.selectors';

/**
 * How long insertText waits for the composer before giving up. Arena re-mounts the
 * composer when a conversation opens or a reply finishes, so a tool result that lands
 * in that gap used to fail with "Could not find the Arena Direct Chat input".
 */
const COMPOSER_WAIT_MS = 5000;

export class ArenaAdapter extends BaseAdapterPlugin {
  readonly name = 'ArenaAdapter';
  readonly version = '1.0.0';
  readonly hostnames = ['arena.ai'];
  readonly capabilities: AdapterCapability[] = ['text-insertion', 'form-submission', 'dom-manipulation'];

  private observer: MutationObserver | null = null;
  private popoverContainer: HTMLElement | null = null;
  private popoverRoot: Root | null = null;
  private isRenderingPopover = false;
  private compactControlStyles: HTMLStyleElement | null = null;
  private popoverRefreshTimer: number | null = null;
  private readonly refreshPopover = () => {
    if (
      this.popoverContainer &&
      this.popoverContainer.isConnected &&
      this.popoverRoot &&
      isSupportedArenaPath(window.location.pathname)
    ) {
      return;
    }
    if (this.popoverRefreshTimer !== null) return;
    this.popoverRefreshTimer = window.setTimeout(() => {
      this.popoverRefreshTimer = null;
      this.ensurePopover();
    }, 100);
  };

  isSupported(): boolean {
    return window.location.hostname === 'arena.ai' &&
      isSupportedArenaPath(window.location.pathname);
  }

  async initialize(context: PluginContext): Promise<void> {
    await super.initialize(context);
  }

  async activate(): Promise<void> {
    if (this.currentStatus === 'active') return;
    await super.activate();
    this.installCompactControlStyles();
    this.observer = new MutationObserver(this.refreshPopover);
    this.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
    window.addEventListener('resize', this.refreshPopover);
    window.addEventListener('popstate', this.refreshPopover);
    this.ensurePopover();
  }

  async deactivate(): Promise<void> {
    if (this.currentStatus === 'inactive' || this.currentStatus === 'disabled') return;
    this.observer?.disconnect();
    this.observer = null;
    if (this.popoverRefreshTimer !== null) {
      window.clearTimeout(this.popoverRefreshTimer);
      this.popoverRefreshTimer = null;
    }
    window.removeEventListener('resize', this.refreshPopover);
    window.removeEventListener('popstate', this.refreshPopover);
    this.removePopover();
    this.compactControlStyles?.remove();
    this.compactControlStyles = null;
    await super.deactivate();
  }

  async cleanup(): Promise<void> {
    await this.deactivate();
    await super.cleanup();
  }

  async insertText(text: string, options?: { targetElement?: HTMLElement }): Promise<boolean> {
    const input = options?.targetElement ?? (await waitForArenaInput(COMPOSER_WAIT_MS));
    if (!(input instanceof HTMLElement) || !input.isConnected || !isEditableArenaInput(input)) {
      // Say what the page does contain: the next failure then shows whether Arena renamed the
      // field, moved it out of its <form>, or never mounted it.
      this.context.logger.error(
        `Could not find the Arena Direct Chat input (waited up to ${COMPOSER_WAIT_MS}ms on ${window.location.pathname}; ${describeArenaInputCandidates()})`,
      );
      return false;
    }

    if (!isArenaTextarea(input)) {
      // Arena's composer is a TipTap/ProseMirror editor: it has no `value` to set.
      const result = await insertTextIntoArenaEditor(input, text);
      if (!result.inserted) {
        this.context.logger.error(`Could not insert text into the Arena composer: ${result.reason}`);
        return false;
      }
      this.context.logger.debug(`Inserted ${text.length} characters into the Arena composer (${result.method})`);
      return true;
    }

    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    const existing = input.value ?? '';
    const nextText = existing.trim().length > 0 ? existing + '\n\n' + text : text;
    const tracker = (input as HTMLTextAreaElement & { _valueTracker?: { setValue(value: string): void } })._valueTracker;
    tracker?.setValue(existing);
    if (setter) setter.call(input, nextText);
    else input.value = nextText;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: nextText }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  async submitForm(options?: { formElement?: HTMLFormElement }): Promise<boolean> {
    const resolveComposer = () => options?.formElement ?? findArenaInput()?.closest('form');
    let button = findArenaSendButton(resolveComposer());
    const startedAt = Date.now();
    const deadline = startedAt + 10000;
    while (!button && Date.now() < deadline) {
      const input = findArenaInput();

      // Nudge React's value tracking for a textarea composer, or fire an input event on ProseMirror.
      if (input && isArenaTextarea(input) && input.value.trim().length > 0) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        const tracker = (input as HTMLTextAreaElement & { _valueTracker?: { setValue(value: string): void } })._valueTracker;
        const currentValue = input.value;
        tracker?.setValue('');
        if (setter) setter.call(input, currentValue);
        input.dispatchEvent(new InputEvent('input', { bubbles: true, data: currentValue }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (input && !isArenaTextarea(input) && (input.textContent ?? '').trim().length > 0 && Date.now() - startedAt > 1200) {
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '' }));
      }
      await new Promise(resolve => window.setTimeout(resolve, 100));
      button = findArenaSendButton(resolveComposer());
    }
    if (!button) {
      this.context.logger.error('Could not find an enabled Arena Direct Chat send button');
      return false;
    }

    button.click();
    return true;
  }

  private ensurePopover(): void {
    if (this.currentStatus !== 'active') return;
    if (!this.isSupported()) {
      this.removePopover();
      return;
    }
    if (this.popoverContainer?.isConnected && this.popoverContainer.childElementCount > 0 && this.popoverContainer.closest('form')) {
      return;
    }
    const insertionPoint = findArenaInsertionPoint();
    if (!insertionPoint) return;
    const isAtInsertionPoint = (container: Element): boolean =>
      container.parentElement === insertionPoint.container &&
      container.nextElementSibling === insertionPoint.insertBefore;
    if (this.popoverContainer?.isConnected) {
      if (!isAtInsertionPoint(this.popoverContainer)) {
        insertionPoint.container.insertBefore(this.popoverContainer, insertionPoint.insertBefore);
      }
      if (this.popoverContainer.childElementCount === 0 && !this.popoverRoot && !this.isRenderingPopover) {
        void this.renderPopover(this.popoverContainer);
      }
      return;
    }
    if (this.popoverContainer) {
      insertionPoint.container.insertBefore(this.popoverContainer, insertionPoint.insertBefore);
      if (this.popoverContainer.childElementCount === 0 && !this.popoverRoot && !this.isRenderingPopover) {
        void this.renderPopover(this.popoverContainer);
      }
      return;
    }

    const existingContainer = document.getElementById('mcp-popover-container');
    if (existingContainer) {
      if (isAtInsertionPoint(existingContainer)) {
        this.popoverContainer = existingContainer as HTMLElement;
        if (this.popoverContainer.childElementCount === 0 && !this.popoverRoot && !this.isRenderingPopover) {
          void this.renderPopover(this.popoverContainer);
        }
        return;
      }
      existingContainer.remove();
    }

    const container = document.createElement('div');
    container.id = 'mcp-popover-container';
    container.dataset.adapter = this.name;
    container.style.display = 'inline-flex';
    container.style.flex = '0 0 auto';
    container.style.alignItems = 'center';
    container.style.margin = '0 4px';
    insertionPoint.container.insertBefore(container, insertionPoint.insertBefore);
    this.popoverContainer = container;
    void this.renderPopover(container);
  }

  private installCompactControlStyles(): void {
    document.getElementById('mcp-arena-compact-control-styles')?.remove();
    const style = document.createElement('style');
    style.id = 'mcp-arena-compact-control-styles';
    style.textContent = `
      #mcp-popover-container[data-adapter="ArenaAdapter"] .mcp-main-button {
        box-sizing: border-box !important;
        width: 36px !important;
        min-width: 36px !important;
        height: 36px !important;
        padding: 0 !important;
        margin: 0 !important;
        font-size: 0 !important;
      }
      #mcp-popover-container[data-adapter="ArenaAdapter"] .mcp-main-button img {
        width: 20px !important;
        height: 20px !important;
        margin: 0 !important;
      }
    `;
    (document.head ?? document.documentElement).appendChild(style);
    this.compactControlStyles = style;
  }

  private async renderPopover(container: HTMLElement): Promise<void> {
    this.isRenderingPopover = true;
    try {
      const [React, ReactDOM, { MCPPopover }] = await Promise.all([
        import('react'),
        import('react-dom/client'),
        import('../../components/mcpPopover/mcpPopover'),
      ]);
      if (this.popoverContainer !== container) return;
      if (!container.isConnected) {
        const insertionPoint = findArenaInsertionPoint();
        if (!insertionPoint) return;
        insertionPoint.container.insertBefore(container, insertionPoint.insertBefore);
      }

      this.popoverRoot?.unmount();
      this.popoverRoot = ReactDOM.createRoot(container);
      this.popoverRoot.render(
        React.createElement(MCPPopover, {
          toggleStateManager: this.createToggleStateManager(),
          adapterName: this.name,
        }),
      );
    } catch (error) {
      this.context.logger.error('Failed to render the Arena MCP control:', error);
      if (this.popoverContainer === container) {
        container.remove();
        this.popoverContainer = null;
      }
    } finally {
      this.isRenderingPopover = false;
    }
  }

  private createToggleStateManager() {
    const ui = this.context.stores.ui;
    const update = () => {
      const container = this.popoverContainer;
      if (!container) return;
      container.dispatchEvent(new CustomEvent('mcp:update-toggle-state', {
        detail: {
          toggleState: {
            mcpEnabled: ui?.mcpEnabled ?? false,
            autoInsert: ui?.preferences?.autoInsert ?? false,
            autoSubmit: ui?.preferences?.autoSubmit ?? false,
            autoExecute: ui?.preferences?.autoExecute ?? false,
          },
        },
      }));
    };

    return {
      getState: () => ({
        mcpEnabled: ui?.mcpEnabled ?? false,
        autoInsert: ui?.preferences?.autoInsert ?? false,
        autoSubmit: ui?.preferences?.autoSubmit ?? false,
        autoExecute: ui?.preferences?.autoExecute ?? false,
      }),
      setMCPEnabled: (enabled: boolean) => {
        ui?.setMCPEnabled?.(enabled, 'arena-mcp-popover-toggle');
        update();
      },
      setAutoInsert: (enabled: boolean) => {
        ui?.updatePreferences?.({ autoInsert: enabled });
        update();
      },
      setAutoSubmit: (enabled: boolean) => {
        ui?.updatePreferences?.({ autoSubmit: enabled });
        update();
      },
      setAutoExecute: (enabled: boolean) => {
        ui?.updatePreferences?.({ autoExecute: enabled });
        update();
      },
      updateUI: update,
    };
  }

  private removePopover(): void {
    this.popoverRoot?.unmount();
    this.popoverRoot = null;
    this.popoverContainer?.remove();
    this.popoverContainer = null;
  }
}
