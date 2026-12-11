/**
 * Text insertion into Arena's TipTap/ProseMirror composer.
 *
 * Why not the obvious routes (measured on arena.ai/c/<id> and /text/direct, Chrome 157):
 *  - `execCommand('insertText')` works but its cost grows with the length of the document: 50 lines
 *    take ~0.13 s, 200 lines ~1.3 s and 400 lines ~4 s, freezing the page on a long tool result.
 *  - A synthetic `paste` is fast but collapses blank lines.
 *  - TipTap's own API (`element.editor`) lives in the page's JS world; a content script runs in an
 *    isolated world and cannot see it.
 * Writing the paragraphs straight into the editor's DOM and letting ProseMirror's DOM observer read
 * the change is fast (2 000 lines in ~0.15 s) and keeps blank lines, indentation, tabs and Unicode
 * exactly. `execCommand` stays as the fallback for when the editor refuses the DOM write.
 *
 * One rule is not negotiable: never insert text made only of whitespace or newlines. ProseMirror
 * reads a block change that holds no visible character as an Enter key press, and Arena sends the
 * message on Enter (a probe submitted unintended messages that way while this was being verified).
 */

export interface ArenaEditorInsertResult {
  inserted: boolean;
  /** How the text got in; absent when nothing was inserted. */
  method?: 'dom' | 'exec-command';
  /** Why the text was not (fully) inserted. */
  reason?: string;
}

const HAS_VISIBLE_CHARACTER = /\S/;

/** One macrotask turn: ProseMirror's mutation observer and React's next render run in it. */
function yieldTask(): Promise<void> {
  return new Promise<void>(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });
}

/** One entry per line, as ProseMirror will hold them (one paragraph per line). */
export function splitArenaEditorLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n');
}

function readBlocks(editor: HTMLElement): string[] {
  return Array.from(editor.children, child => child.textContent ?? '');
}

function sameBlocks(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((block, index) => block === b[index]);
}

function endsWithLines(blocks: readonly string[], lines: readonly string[]): boolean {
  const offset = blocks.length - lines.length;
  return offset >= 0 && lines.every((line, index) => blocks[offset + index] === line);
}

/** The editor's last paragraphs are `lines`, ignoring one trailing empty paragraph the editor may add itself. */
export function editorEndsWithLines(editor: HTMLElement, lines: readonly string[]): boolean {
  const blocks = readBlocks(editor);
  return (
    endsWithLines(blocks, lines) ||
    (blocks[blocks.length - 1] === '' && endsWithLines(blocks.slice(0, -1), lines))
  );
}

function moveCaretToEnd(editor: HTMLElement): void {
  try {
    const last = editor.lastElementChild;
    if (!last) return;
    const range = editor.ownerDocument.createRange();
    range.selectNodeContents(last);
    range.collapse(false);
    const selection = editor.ownerDocument.defaultView?.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  } catch {
    // The caret position is a convenience; the text is already in the editor.
  }
}

/**
 * Append `text` to the composer, one paragraph per line, after whatever the user already typed
 * (separated by a blank line, like the textarea composer does). Resolves once ProseMirror has
 * either kept the change or refused it.
 */
export async function insertTextIntoArenaEditor(editor: HTMLElement, text: string): Promise<ArenaEditorInsertResult> {
  if (!HAS_VISIBLE_CHARACTER.test(text)) {
    return {
      inserted: false,
      reason: 'refusing whitespace-only text: ProseMirror reads it as an Enter key press and Arena would send the message',
    };
  }

  const doc = editor.ownerDocument;
  const lines = splitArenaEditorLines(text);
  const before = readBlocks(editor);
  const hasExisting = (editor.textContent ?? '').trim().length > 0;
  const paragraph = (line: string): HTMLParagraphElement => {
    const element = doc.createElement('p');
    if (line) element.textContent = line;
    return element;
  };

  editor.focus();
  const paragraphs = lines.map(paragraph);
  if (hasExisting) editor.append(paragraph(''), ...paragraphs);
  else editor.replaceChildren(...paragraphs);
  moveCaretToEnd(editor);

  // ProseMirror reads the change in a mutation-observer microtask; the second turn lets the app
  // re-render (the send button appears) before the caller looks for it.
  await yieldTask();
  await yieldTask();

  // "Changed" counts as much as "ends with the text": when the composer already ended with the same
  // lines, an editor that reverted our write would otherwise look like a success.
  const changed = !sameBlocks(readBlocks(editor), before);
  if (changed && editorEndsWithLines(editor, lines)) return { inserted: true, method: 'dom' };
  if (changed) {
    // The editor kept something else than what we wrote. Do not insert the text a second time.
    return { inserted: false, reason: 'the editor rewrote the inserted paragraphs; its content was left as it is' };
  }

  // ProseMirror reverted the DOM write (it did not take it for input): use the browser's own command.
  editor.focus();
  moveCaretToEnd(editor);
  const accepted = doc.execCommand('insertText', false, hasExisting ? `\n\n${text}` : text);
  await yieldTask();
  if (accepted && !sameBlocks(readBlocks(editor), before) && editorEndsWithLines(editor, lines)) {
    return { inserted: true, method: 'exec-command' };
  }
  return {
    inserted: false,
    reason: accepted
      ? 'the editor dropped the text inserted with the insertText command'
      : 'the editor rejected both a DOM write and the insertText command',
  };
}
