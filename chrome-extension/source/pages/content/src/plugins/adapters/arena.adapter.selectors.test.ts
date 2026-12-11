import { describe, expect, test } from 'bun:test';
import { findArenaSendButton, isArenaStopButton } from './arena.adapter.selectors';

const createMockButton = ({
  type = 'submit',
  ariaLabel = null as string | null,
  title = '',
  textContent = '',
  hasRect = false,
  hasPath = false,
  disabled = false,
} = {}): HTMLButtonElement => {
  const attributes = new Map<string, string>();
  if (type) attributes.set('type', type);
  if (ariaLabel) attributes.set('aria-label', ariaLabel);
  if (title) attributes.set('title', title);
  if (disabled) attributes.set('disabled', '');

  const svgMock = {
    querySelector: (selector: string) => {
      if (selector === 'rect' && hasRect) return {} as Element;
      if (selector === 'path' && hasPath) return {} as Element;
      return null;
    },
  };

  return {
    type,
    title,
    disabled,
    textContent,
    getAttribute: (name: string) => attributes.get(name) ?? null,
    hasAttribute: (name: string) => attributes.has(name),
    querySelector: (selector: string) => {
      if (selector === 'svg' && (hasRect || hasPath)) return svgMock as unknown as Element;
      return null;
    },
    getClientRects: () => [{ width: 32, height: 32 }],
  } as unknown as HTMLButtonElement;
};

describe('isArenaStopButton and findArenaSendButton', () => {
  test('identifies stop-generation button by accessible label or square SVG rect icon', () => {
    const labeledStopBtn = createMockButton({ ariaLabel: 'Stop generating', hasPath: true });
    const squareIconStopBtn = createMockButton({ hasRect: true, hasPath: false });
    const sendArrowBtn = createMockButton({ ariaLabel: 'Send message', hasRect: false, hasPath: true });

    expect(isArenaStopButton(labeledStopBtn)).toBe(true);
    expect(isArenaStopButton(squareIconStopBtn)).toBe(true);
    expect(isArenaStopButton(sendArrowBtn)).toBe(false);
  });

  test('findArenaSendButton ignores active stop-square button and returns send arrow button when available', () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        ...(globalThis as any).window,
        getComputedStyle: () => ({ display: 'inline-flex', visibility: 'visible', opacity: '1' }),
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: { hidden: false },
    });

    try {
      const stopBtn = createMockButton({ type: 'submit', hasRect: true, hasPath: false });
      const composerWithStopOnly = {
        querySelectorAll: () => [stopBtn],
      } as unknown as Element;

      expect(findArenaSendButton(composerWithStopOnly)).toBeUndefined();

      const sendBtn = createMockButton({ type: 'submit', hasRect: false, hasPath: true });
      const composerWithSend = {
        querySelectorAll: () => [sendBtn],
      } as unknown as Element;

      expect(findArenaSendButton(composerWithSend)).toBe(sendBtn);
    } finally {
      if (originalWindow) {
        Object.defineProperty(globalThis, 'window', originalWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
      if (originalDocument) {
        Object.defineProperty(globalThis, 'document', originalDocument);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
    }
  });
});
