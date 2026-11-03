const ARENA_INPUT_SELECTOR = 'form textarea[name="message"]';

export function isSupportedArenaPath(pathname: string): boolean {
  const normalizedPath = pathname.replace(/\/+$/, '');
  return normalizedPath === '/text/direct' || /^\/c\/[^/]+$/.test(normalizedPath);
}

export function isVisibleArenaElement(element: Element): boolean {
  const style = window.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
}

export function findArenaInput(doc: Document = document): HTMLTextAreaElement | undefined {
  return Array.from(doc.querySelectorAll<HTMLTextAreaElement>(ARENA_INPUT_SELECTOR)).find(input =>
    isVisibleArenaElement(input) && !input.disabled && !input.readOnly,
  );
}

export function findArenaSendButton(
  composer: Element | null | undefined,
  enabledOnly = true,
): HTMLButtonElement | undefined {
  return Array.from(composer?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(button => {
    const accessibleName = [
      button.getAttribute('aria-label') ?? '',
      button.title,
      button.getAttribute('data-testid') ?? '',
    ].join(' ').toLowerCase();
    const isSendButton = button.type === 'submit' || /\b(send|submit)\b/.test(accessibleName);
    const isEnabled = !button.disabled && button.getAttribute('aria-disabled') !== 'true';
    return isVisibleArenaElement(button) && isSendButton && (!enabledOnly || isEnabled);
  });
}

export function findArenaInsertionPoint(
  doc: Document = document,
): { container: Element; insertBefore: Element | null } | null {
  const composer = findArenaInput(doc)?.closest('form');
  if (!composer) return null;

  const attachButton = Array.from(composer.querySelectorAll<HTMLButtonElement>('button')).find(button => {
    const accessibleName = `${button.getAttribute('aria-label') ?? ''} ${button.title}`.toLowerCase();
    return isVisibleArenaElement(button) &&
      /\b(add|attach|upload)\b.*\b(file|files|image|images)\b/.test(accessibleName);
  });
  const sendButton = findArenaSendButton(composer, false);
  const anchor = attachButton ?? sendButton;
  const actionContainer = anchor?.parentElement;
  if (!anchor || !actionContainer) return null;

  return {
    container: actionContainer,
    insertBefore: attachButton ? attachButton.nextElementSibling : sendButton ?? null,
  };
}
