import { LogLevel, ILoggerStorage } from './types.js';

const STORAGE_KEY = 'mcp_logger_config';

function isChromeStorageAvailable(): boolean {
  try {
    return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id) && Boolean(chrome.storage?.local);
  } catch {
    return false;
  }
}

/**
 * Chrome Storage-based logger persistence
 */
export class LoggerStorage implements ILoggerStorage {
  private storageKey: string;

  constructor(storageKey: string = STORAGE_KEY) {
    this.storageKey = storageKey;
  }

  /**
   * Get the global log level from storage
   */
  async getLevel(): Promise<LogLevel | null> {
    try {
      if (!isChromeStorageAvailable()) {
        return null;
      }

      const result = await chrome.storage.local.get(this.storageKey);
      const config = result[this.storageKey];

      if (config && typeof config.level === 'number') {
        return config.level as LogLevel;
      }

      return null;
    } catch (error) {
      console.debug('[LoggerStorage] Failed to get level:', error);
      return null;
    }
  }

  /**
   * Set the global log level in storage
   */
  async setLevel(level: LogLevel): Promise<void> {
    try {
      if (!isChromeStorageAvailable()) {
        return;
      }

      const existing = await chrome.storage.local.get(this.storageKey);
      const config = existing[this.storageKey] || {};

      config.level = level;

      await chrome.storage.local.set({ [this.storageKey]: config });
    } catch (error) {
      console.debug('[LoggerStorage] Failed to set level:', error);
    }
  }

  /**
   * Get component-specific log levels from storage
   */
  async getComponentLevels(): Promise<Record<string, LogLevel>> {
    try {
      if (!isChromeStorageAvailable()) {
        return {};
      }

      const result = await chrome.storage.local.get(this.storageKey);
      const config = result[this.storageKey];

      if (config && config.componentLevels) {
        return config.componentLevels;
      }

      return {};
    } catch (error) {
      console.debug('[LoggerStorage] Failed to get component levels:', error);
      return {};
    }
  }

  /**
   * Set a component-specific log level in storage
   */
  async setComponentLevel(component: string, level: LogLevel): Promise<void> {
    try {
      if (!isChromeStorageAvailable()) {
        return;
      }

      const existing = await chrome.storage.local.get(this.storageKey);
      const config = existing[this.storageKey] || {};

      if (!config.componentLevels) {
        config.componentLevels = {};
      }

      config.componentLevels[component] = level;

      await chrome.storage.local.set({ [this.storageKey]: config });
    } catch (error) {
      console.debug('[LoggerStorage] Failed to set component level:', error);
    }
  }

  /**
   * Clear all logger configuration from storage
   */
  async clear(): Promise<void> {
    try {
      if (!isChromeStorageAvailable()) {
        return;
      }

      await chrome.storage.local.remove(this.storageKey);
    } catch (error) {
      console.debug('[LoggerStorage] Failed to clear storage:', error);
    }
  }
}
