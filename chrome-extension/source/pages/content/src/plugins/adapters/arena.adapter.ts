import type { Root } from 'react-dom/client';
import { BaseAdapterPlugin } from './base.adapter';
import type { AdapterCapability, PluginContext } from '../plugin-types';
import {
  findArenaInput,
  findArenaInsertionPoint,
  findArenaSendButton,
  isSupportedArenaPath,
} from './arena.adapter.selectors';

export class ArenaAdapter extends BaseAdapterPlugin {
  readonly name = 'ArenaAdapter';
  readonly version = '1.0.0';
  readonly hostnames = ['arena.ai'];
  readonly capabilities: AdapterCapability[] = ['text-insertion', 'form-submission', 'dom-manipulation'];

  private observer: MutationObserver | null = null;
  private popoverContainer: HTMLElement | null = null;
  private popoverRoot: Root | null = null;
  private compactControlStyles: HTMLStyleElement | null = null;
  private popoverRefreshTimer: number | null = null;
  private readonly refreshPopover = () => {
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
    const input = options?.targetElement ?? findArenaInput();
    if (!(input instanceof HTMLTextAreaElement) || !input.isConnected || input.disabled || input.readOnly) {
      this.context.logger.error('Could not find the Arena Direct Chat input');
      return false;
    }

    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(input, text);
    else input.value = text;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: text }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  async submitForm(options?: { formElement?: HTMLFormElement }): Promise<boolean> {
    const composer = options?.formElement ?? findArenaInput()?.closest('form');
    const button = findArenaSendButton(composer);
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
    const insertionPoint = findArenaInsertionPoint();
    if (!insertionPoint) return;
    const isAtInsertionPoint = (container: Element): boolean =>
      container.parentElement === insertionPoint.container &&
      container.nextElementSibling === insertionPoint.insertBefore;
    if (this.popoverContainer?.isConnected) {
      if (isAtInsertionPoint(this.popoverContainer)) return;
      insertionPoint.container.insertBefore(this.popoverContainer, insertionPoint.insertBefore);
      return;
    }
    if (this.popoverContainer) {
      insertionPoint.container.insertBefore(this.popoverContainer, insertionPoint.insertBefore);
      return;
    }

    const existingContainer = document.getElementById('mcp-popover-container');
    if (existingContainer) {
      if (isAtInsertionPoint(existingContainer)) {
        this.popoverContainer = existingContainer as HTMLElement;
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
    try {
      const [React, ReactDOM, { MCPPopover }] = await Promise.all([
        import('react'),
        import('react-dom/client'),
        import('../../components/mcpPopover/mcpPopover'),
      ]);
      if (!container.isConnected || this.popoverContainer !== container) return;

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
