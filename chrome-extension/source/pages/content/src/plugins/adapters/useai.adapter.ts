import type { Root } from 'react-dom/client'
import { BaseAdapterPlugin } from './base.adapter'
import type { AdapterCapability, PluginContext } from '../plugin-types'
import {
  findUseAIInput,
  findUseAIInsertionPoint,
  findUseAISendButton,
} from './useai.adapter.selectors'

export class UseAIAdapter extends BaseAdapterPlugin {
  readonly name = 'UseAIAdapter'
  readonly version = '1.0.0'
  readonly hostnames = ['use.ai']
  readonly capabilities: AdapterCapability[] = ['text-insertion', 'form-submission', 'dom-manipulation']

  private observer: MutationObserver | null = null
  private popoverContainer: HTMLElement | null = null
  private popoverRoot: Root | null = null
  private compactControlStyles: HTMLStyleElement | null = null
  private readonly refreshPopover = () => this.ensurePopover()

  async initialize(context: PluginContext): Promise<void> {
    await super.initialize(context)
  }

  async activate(): Promise<void> {
    if (this.currentStatus === 'active') return
    await super.activate()
    this.installCompactControlStyles()
    this.observer = new MutationObserver(this.refreshPopover)
    this.observer.observe(document.documentElement, { childList: true, subtree: true })
    window.addEventListener('popstate', this.refreshPopover)
    this.ensurePopover()
  }

  async deactivate(): Promise<void> {
    if (this.currentStatus === 'inactive' || this.currentStatus === 'disabled') return
    this.observer?.disconnect()
    this.observer = null
    window.removeEventListener('popstate', this.refreshPopover)
    this.removePopover()
    this.compactControlStyles?.remove()
    this.compactControlStyles = null
    await super.deactivate()
  }

  async cleanup(): Promise<void> {
    await this.deactivate()
    await super.cleanup()
  }

  async insertText(text: string, options?: { targetElement?: HTMLElement }): Promise<boolean> {
    const input = options?.targetElement ?? findUseAIInput()
    if (!input || !input.isConnected || (input instanceof HTMLTextAreaElement && (input.disabled || input.readOnly))) {
      this.context.logger.error('Could not find an editable Use AI chat composer')
      return false
    }

    input.focus()
    if (input instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (!setter) {
        this.context.logger.error('Could not access the Use AI composer value setter')
        return false
      }
      setter.call(input, text)
      input.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    }

    if (input.getAttribute('contenteditable') !== 'true') {
      this.context.logger.error('Use AI chat composer is not an editable text area')
      return false
    }
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(input)
    selection?.removeAllRanges()
    selection?.addRange(range)
    return document.execCommand('insertText', false, text)
  }

  async submitForm(): Promise<boolean> {
    const input = findUseAIInput()
    const button = input ? findUseAISendButton(input) : undefined
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') {
      this.context.logger.error('Could not find an enabled Use AI send button')
      return false
    }
    button.click()
    return true
  }

  private ensurePopover(): void {
    if (this.currentStatus !== 'active') return
    if (this.popoverContainer?.isConnected) return

    this.disposeDisconnectedPopover()
    if (document.getElementById('mcp-popover-container')) return

    const insertionPoint = findUseAIInsertionPoint()
    if (!insertionPoint) return

    const container = document.createElement('div')
    container.id = 'mcp-popover-container'
    container.dataset.adapter = this.name
    container.style.display = 'inline-flex'
    container.style.flex = '0 0 auto'
    container.style.alignItems = 'center'
    container.style.margin = '0 4px'
    insertionPoint.container.insertBefore(container, insertionPoint.insertBefore)
    this.popoverContainer = container
    void this.renderPopover(container)
  }

  private installCompactControlStyles(): void {
    document.getElementById('mcp-useai-compact-control-styles')?.remove()
    const style = document.createElement('style')
    style.id = 'mcp-useai-compact-control-styles'
    style.textContent = `
      #mcp-popover-container .mcp-main-button {
        box-sizing: border-box !important;
        width: 36px !important;
        min-width: 36px !important;
        height: 36px !important;
        padding: 0 !important;
        margin: 0 !important;
        font-size: 0 !important;
      }
      #mcp-popover-container .mcp-main-button img {
        width: 20px !important;
        height: 20px !important;
        margin: 0 !important;
      }
    `
    ;(document.head ?? document.documentElement).appendChild(style)
    this.compactControlStyles = style
  }

  private async renderPopover(container: HTMLElement): Promise<void> {
    try {
      const [React, ReactDOM, { MCPPopover }] = await Promise.all([
        import('react'),
        import('react-dom/client'),
        import('../../components/mcpPopover/mcpPopover'),
      ])
      if (!container.isConnected || this.popoverContainer !== container) return

      this.popoverRoot = ReactDOM.createRoot(container)
      this.popoverRoot.render(
        React.createElement(MCPPopover, {
          toggleStateManager: this.createToggleStateManager(),
          adapterName: this.name,
        }),
      )
    } catch (error) {
      this.context.logger.error('Failed to render the Use AI MCP control:', error)
      if (this.popoverContainer === container) {
        container.remove()
        this.popoverContainer = null
      }
    }
  }

  private createToggleStateManager() {
    const ui = this.context.stores.ui
    const update = () => {
      const container = this.popoverContainer
      if (!container) return
      container.dispatchEvent(new CustomEvent('mcp:update-toggle-state', {
        detail: {
          toggleState: {
            mcpEnabled: ui?.mcpEnabled ?? false,
            autoInsert: ui?.preferences?.autoInsert ?? false,
            autoSubmit: ui?.preferences?.autoSubmit ?? false,
            autoExecute: ui?.preferences?.autoExecute ?? false,
          },
        },
      }))
    }

    return {
      getState: () => ({
        mcpEnabled: ui?.mcpEnabled ?? false,
        autoInsert: ui?.preferences?.autoInsert ?? false,
        autoSubmit: ui?.preferences?.autoSubmit ?? false,
        autoExecute: ui?.preferences?.autoExecute ?? false,
      }),
      setMCPEnabled: (enabled: boolean) => {
        ui?.setMCPEnabled?.(enabled, 'useai-mcp-popover-toggle')
        update()
      },
      setAutoInsert: (enabled: boolean) => {
        ui?.updatePreferences?.({ autoInsert: enabled })
        update()
      },
      setAutoSubmit: (enabled: boolean) => {
        ui?.updatePreferences?.({ autoSubmit: enabled })
        update()
      },
      setAutoExecute: (enabled: boolean) => {
        ui?.updatePreferences?.({ autoExecute: enabled })
        update()
      },
      updateUI: update,
    }
  }

  private disposeDisconnectedPopover(): void {
    if (this.popoverContainer?.isConnected) return
    this.popoverRoot?.unmount()
    this.popoverRoot = null
    this.popoverContainer = null
  }

  private removePopover(): void {
    this.popoverRoot?.unmount()
    this.popoverRoot = null
    this.popoverContainer?.remove()
    this.popoverContainer = null
  }
}
