/**
 * Legacy composer: a named textarea. Direct Chat's composer used to be
 * `form textarea[name="message"]`; the second entry only matters if Arena stops
 * wrapping the field in a <form>.
 */
const ARENA_TEXTAREA_SELECTORS = ['form textarea[name="message"]', 'textarea[name="message"]'] as const;
/**
 * Current composer: a TipTap/ProseMirror editor (`div.tiptap.ProseMirror[contenteditable]`) inside a
 * <form>. On /text/direct and /c/<id> Arena renders no prompt <textarea> any more: the page's only
 * <textarea> is the hidden reCAPTCHA response field.
 */
const ARENA_EDITOR_SELECTOR = 'form .ProseMirror[contenteditable]';
/** Last resort for a renamed field: see findArenaInput. */
const ARENA_FALLBACK_SELECTOR = 'form textarea, form [contenteditable="true"]';

export function isSupportedArenaPath(pathname: string): boolean {
  const normalizedPath = pathname.replace(/\/+$/, '');
  return normalizedPath === '/text/direct' || /^\/c\/[^/]+$/.test(normalizedPath);
}

export function isVisibleArenaElement(element: Element): boolean {
  const style = window.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden' && (document.hidden || element.getClientRects().length > 0);
}

export function isArenaTextarea(input: Element): input is HTMLTextAreaElement {
  return input.tagName === 'TEXTAREA';
}

/** Whether the field accepts input right now, ignoring layout (a caller may hand us its own element). */
export function isEditableArenaInput(input: HTMLElement): boolean {
  if (isArenaTextarea(input)) return !input.disabled && !input.readOnly;
  // A locked TipTap editor turns `contenteditable` off or marks itself aria-disabled.
  return input.getAttribute('contenteditable') !== 'false' && input.getAttribute('aria-disabled') !== 'true';
}

function isUsableArenaInput(input: HTMLElement): boolean {
  return isVisibleArenaElement(input) && isEditableArenaInput(input);
}

/** A composer form can attach files, send, or stop an active/stuck generation; a message editor or a dialog form cannot. */
function ownsComposerControls(form: Element | null): boolean {
  return (
    form !== null &&
    (findArenaAttachButton(form) !== undefined ||
      findArenaSendButton(form, false) !== undefined ||
      findArenaStopButton(form) !== undefined)
  );
}

/**
 * The composer field: a TipTap editor today, a textarea in earlier versions of the page.
 * Returns `undefined` while it is missing or busy, so callers can wait for it.
 */
export function findArenaInput(doc: Document = document): HTMLElement | undefined {
  for (const selector of ARENA_TEXTAREA_SELECTORS) {
    const match = Array.from(doc.querySelectorAll<HTMLElement>(selector)).find(isUsableArenaInput);
    if (match) return match;
  }
  // The composer exists but is busy (Arena disables it while a reply streams). Report "not usable
  // yet" so the caller waits for it, instead of typing into another textarea such as an open
  // message editor or a dialog.
  if (doc.querySelectorAll(ARENA_TEXTAREA_SELECTORS[1]).length > 0) return undefined;

  const editors = Array.from(doc.querySelectorAll<HTMLElement>(ARENA_EDITOR_SELECTOR));
  if (editors.length > 0) {
    // A lone editor is the composer. With several (a message being edited next to the composer),
    // only an editor whose form can attach files or send is the composer; the composer is also the
    // last one in document order. A composer that exists but is locked reports "not usable yet"
    // rather than falling back to the wrong editor.
    const composers =
      editors.length === 1 ? editors : editors.filter(editor => ownsComposerControls(editor.closest('form')));
    return composers.filter(isUsableArenaInput).pop();
  }

  // A renamed field: accept a usable textarea or editor only when its form owns a send or attach
  // button, so a field of an unrelated form (feedback dialog, settings) is never taken for the composer.
  return Array.from(doc.querySelectorAll<HTMLElement>(ARENA_FALLBACK_SELECTOR)).find(
    input => isUsableArenaInput(input) && ownsComposerControls(input.closest('form')),
  );
}

/**
 * Resolve with the composer as soon as it is usable, or `undefined`
 * once `timeoutMs` has passed. Arena re-mounts the composer when a conversation
 * opens or a response finishes, so a lookup that runs right after a tool result
 * can land in that gap (`submitForm` waits for the send button for the same reason).
 */
export async function waitForArenaInput(
  timeoutMs: number,
  { doc = document, pollMs = 100 }: { doc?: Document; pollMs?: number } = {},
): Promise<HTMLElement | undefined> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let input = findArenaInput(doc);
  while (!input && Date.now() < deadline) {
    await new Promise<void>(resolve => setTimeout(resolve, pollMs));
    input = findArenaInput(doc);
  }
  return input;
}

/** One line per text field on the page (textareas, then editors), for the "input not found" log. */
export function describeArenaInputCandidates(doc: Document = document): string {
  const areas = Array.from(doc.querySelectorAll<HTMLTextAreaElement>('textarea')).map((area, index) => {
    const traits = [
      area.name ? `name="${area.name}"` : 'unnamed',
      area.closest('form') ? 'in form' : 'no form',
      isVisibleArenaElement(area) ? 'visible' : 'hidden',
      area.disabled ? 'disabled' : '',
      area.readOnly ? 'read-only' : '',
    ].filter(Boolean);
    return `textarea #${index} ${traits.join(' ')}`;
  });
  const editors = Array.from(doc.querySelectorAll<HTMLElement>('[contenteditable]')).map((editor, index) => {
    const traits = [
      editor.classList.contains('ProseMirror') ? 'ProseMirror' : 'plain',
      `contenteditable="${editor.getAttribute('contenteditable')}"`,
      editor.getAttribute('aria-disabled') === 'true' ? 'aria-disabled' : '',
      editor.closest('form') ? 'in form' : 'no form',
      isVisibleArenaElement(editor) ? 'visible' : 'hidden',
    ].filter(Boolean);
    return `editor #${index} ${traits.join(' ')}`;
  });
  const fields = [...areas, ...editors];
  return fields.length === 0 ? 'the page has no <textarea> or contenteditable field' : fields.join('; ');
}

export function isArenaStopButton(button: HTMLButtonElement): boolean {
  const accessibleName = [
    button.getAttribute('aria-label') ?? '',
    button.title,
    button.getAttribute('data-testid') ?? '',
    button.textContent ?? '',
  ]
    .join(' ')
    .toLowerCase();
  if (/\b(stop|cancel|abort)\b/.test(accessibleName)) {
    return true;
  }
  // Arena's stop-generation icon renders an SVG square (<rect>) without a send arrow path
  const svg = button.querySelector('svg');
  if (svg && svg.querySelector('rect') && !svg.querySelector('path')) {
    return true;
  }
  return false;
}

export function findArenaStopButton(composer: Element | null | undefined): HTMLButtonElement | undefined {
  return Array.from(composer?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
    button => isVisibleArenaElement(button) && isArenaStopButton(button),
  );
}

export function findArenaSendButton(
  composer: Element | null | undefined,
  enabledOnly = true,
): HTMLButtonElement | undefined {
  return Array.from(composer?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(button => {
    if (isArenaStopButton(button)) {
      return false;
    }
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

/** The composer's "Add files" button. Unlike the send button it is there while the composer is empty. */
export function findArenaAttachButton(composer: Element | null | undefined): HTMLButtonElement | undefined {
  return Array.from(composer?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(button => {
    const accessibleName = `${button.getAttribute('aria-label') ?? ''} ${button.title}`.toLowerCase();
    return isVisibleArenaElement(button) &&
      /\b(add|attach|upload)\b.*\b(file|files|image|images)\b/.test(accessibleName);
  });
}

export function findArenaInsertionPoint(
  doc: Document = document,
): { container: Element; insertBefore: Element | null } | null {
  const composer = findArenaInput(doc)?.closest('form');
  if (!composer) return null;

  const attachButton = findArenaAttachButton(composer);
  const sendButton = findArenaSendButton(composer, false) ?? findArenaStopButton(composer);
  const anchor = attachButton ?? sendButton;
  const actionContainer = anchor?.parentElement;
  if (!anchor || !actionContainer) return null;

  return {
    container: actionContainer,
    insertBefore: attachButton ? attachButton.nextElementSibling : sendButton ?? null,
  };
}
