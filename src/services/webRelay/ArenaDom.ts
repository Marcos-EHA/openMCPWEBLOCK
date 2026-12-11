/**
 * Arena (arena.ai) page structure as seen by the JavaScript the relay injects over CDP: prompt delivery in
 * PlatformAdapters, and the "composer is ready" checks in SessionBroker, StartupChecker and ChromeCDP.
 *
 * Composer. Arena used to render the prompt as `form textarea[name="message"]`. On /text/direct and /c/<id> it is now a
 * TipTap/ProseMirror editor, `div.tiptap.ProseMirror[contenteditable]`, inside a <form>; the only <textarea> left on
 * the page is the hidden reCAPTCHA response field. Both shapes are accepted, so a textarea that comes back in some
 * variant of the page keeps working.
 *
 * Transcript. Messages are the rows of `ol[data-perf-target="transcript"]`, laid out with
 * `flex-direction: column-reverse`, so the newest row is the first child. A user row is right-aligned (`justify-end`);
 * an assistant row keeps its reply in a `.prose` block. Rows carry no author attribute, and the Like / Dislike
 * buttons only appear once a reply is complete, so neither can identify a reply that is still streaming.
 *
 * The Chrome extension cannot import this file. Its copy of the composer lookup is
 * chrome-extension/source/pages/content/src/plugins/adapters/arena.adapter.selectors.ts (findArenaInput): keep the two
 * in step. ArenaDom.browser.test.ts runs both on the same pages and fails when they pick different fields.
 */

/** Matches the composer in either shape. Enough for a presence check; use ARENA_FIND_COMPOSER_EXPRESSION for a usable one. */
export const ARENA_COMPOSER_SELECTOR = 'form textarea[name="message"], form .ProseMirror[contenteditable]'

/** The list of messages. */
export const ARENA_TRANSCRIPT_SELECTOR = '[data-perf-target="transcript"]'

/** One assistant reply: a transcript row that is not right-aligned and holds a `.prose` block. */
export const ARENA_ASSISTANT_ROW_SELECTOR =
  `${ARENA_TRANSCRIPT_SELECTOR} > div:not(.justify-end):has(.prose)`

/**
 * JavaScript expression that evaluates to the usable composer (rendered and editable) or null. It only reads the
 * DOM, so it runs in any world, and it only calls querySelectorAll so that small DOM doubles can drive it.
 * Order, as in the extension: a usable textarea named "message"; a "message" textarea that exists but is locked means
 * "busy", so nothing else is guessed; the ProseMirror editor (with several on the page, a message being edited next to
 * the composer, only an editor whose form can attach files or send is the composer and the last one in document order
 * wins; a locked composer yields null); last, a renamed field whose form can attach files or send.
 */
export const ARENA_FIND_COMPOSER_EXPRESSION = `(function() {
  const isVisible = element => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 &&
      style.visibility !== 'hidden' && style.display !== 'none';
  };
  const isEditable = element => element.tagName === 'TEXTAREA'
    ? !element.disabled && !element.readOnly
    : element.getAttribute('contenteditable') !== 'false' &&
      element.getAttribute('aria-disabled') !== 'true';
  const isUsable = element => isVisible(element) && isEditable(element);
  const ownsComposerControls = form => !!form && Array.from(form.querySelectorAll('button')).some(button => {
    const label = ((button.getAttribute('aria-label') || '') + ' ' + (button.title || '')).toLowerCase();
    return button.type === 'submit' ||
      /\\b(send|submit)\\b|\\b(add|attach|upload)\\b.*\\b(file|files|image|images)\\b/.test(label);
  });
  for (const selector of ['form textarea[name="message"]', 'textarea[name="message"]']) {
    const match = Array.from(document.querySelectorAll(selector)).find(isUsable);
    if (match) return match;
  }
  if (document.querySelectorAll('textarea[name="message"]').length > 0) return null;
  const editors = Array.from(document.querySelectorAll('form .ProseMirror[contenteditable]'));
  if (editors.length > 0) {
    const composers = editors.length === 1
      ? editors
      : editors.filter(editor => ownsComposerControls(editor.closest('form')));
    return composers.filter(isUsable).pop() || null;
  }
  return Array.from(document.querySelectorAll('form textarea, form [contenteditable="true"]'))
    .find(field => isUsable(field) && ownsComposerControls(field.closest('form'))) || null;
})()`

/**
 * True only on an Arena Direct Chat route (/text/direct or /c/<id>) whose composer can take input right now.
 * Evaluated with Runtime.evaluate by SessionBroker's readiness probe.
 */
export const ARENA_COMPOSER_CHECK_EXPRESSION = `(() => {
  const pathname = location.pathname.replace(/\\/+$/, '');
  if (location.hostname !== 'arena.ai' ||
      !(/^\\/c\\/[^/]+$/.test(pathname) || pathname === '/text/direct')) {
    return false;
  }
  return ${ARENA_FIND_COMPOSER_EXPRESSION} !== null;
})()`
