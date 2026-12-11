/**
 * Text insertion into Arena's TipTap/ProseMirror composer (arena.adapter.editor.ts).
 *
 * Bun has no DOM, so the editor is a small double that implements only what the module touches:
 * `children`, `textContent`, `lastElementChild`, `focus`, `append`, `replaceChildren` and an
 * `ownerDocument` with `createElement`, `createRange`, `defaultView.getSelection` and `execCommand`.
 * The double can also behave like ProseMirror does when it does not like a change made straight to
 * its DOM (revert it, rewrite it) and like `execCommand('insertText')` (apply, drop, reject).
 *
 * Run: bun test chrome-extension/source/pages/content/src/plugins/adapters/arena.adapter.editor.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { editorEndsWithLines, insertTextIntoArenaEditor, splitArenaEditorLines } from './arena.adapter.editor';

interface Paragraph {
  tagName: 'P';
  textContent: string;
}

const paragraph = (text = ''): Paragraph => ({ tagName: 'P', textContent: text });

/** What the editor does with paragraphs written straight into its DOM. */
type DomWriteBehavior = 'keep' | 'revert' | 'rewrite' | 'keep-with-trailing-paragraph';
/** What `document.execCommand('insertText')` does. */
type ExecBehavior = 'apply' | 'drop' | 'reject';

interface FakeEditorOptions {
  /** Paragraphs at the start. The default is TipTap's single empty placeholder paragraph. */
  initial?: string[];
  onDomWrite?: DomWriteBehavior;
  execCommand?: ExecBehavior;
}

function createFakeEditor({ initial = [''], onDomWrite = 'keep', execCommand = 'apply' }: FakeEditorOptions = {}) {
  // Always replaced, never mutated in place: a "revert" is just putting the old array back.
  let blocks: Paragraph[] = initial.map(paragraph);
  const log = {
    focusCalls: 0,
    selectionsPlaced: 0,
    domWrites: [] as string[],
    execCalls: [] as string[],
  };

  const afterDomWrite = (snapshot: Paragraph[]) => {
    // ProseMirror reads a DOM change in a mutation-observer microtask.
    queueMicrotask(() => {
      if (onDomWrite === 'revert') blocks = snapshot;
      else if (onDomWrite === 'rewrite') blocks = [paragraph('something else')];
      else if (onDomWrite === 'keep-with-trailing-paragraph') blocks = [...blocks, paragraph('')];
    });
  };

  const ownerDocument = {
    createElement: (tag: string) => {
      if (tag !== 'p') throw new Error(`Unexpected element in test double: ${tag}`);
      return paragraph();
    },
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    defaultView: {
      getSelection: () => ({
        removeAllRanges() {},
        addRange() {
          log.selectionsPlaced++;
        },
      }),
    },
    execCommand: (command: string, _showUi: boolean, value: string) => {
      log.execCalls.push(`${command}:${value}`);
      if (command !== 'insertText' || execCommand === 'reject') return false;
      if (execCommand === 'apply') {
        // Like Chrome in a contenteditable: the first line continues the last paragraph, every
        // further line starts a new one.
        const [first = '', ...rest] = value.split('\n');
        const base = blocks.length > 0 ? blocks : [paragraph()];
        const last = base[base.length - 1]!;
        blocks = [...base.slice(0, -1), paragraph(last.textContent + first), ...rest.map(paragraph)];
      }
      return true;
    },
  };

  const editor = {
    ownerDocument,
    get children() {
      return blocks;
    },
    get textContent() {
      return blocks.map(block => block.textContent).join('');
    },
    get lastElementChild() {
      return blocks[blocks.length - 1] ?? null;
    },
    focus() {
      log.focusCalls++;
    },
    append(...nodes: Paragraph[]) {
      const snapshot = blocks;
      blocks = [...blocks, ...nodes];
      log.domWrites.push('append');
      afterDomWrite(snapshot);
    },
    replaceChildren(...nodes: Paragraph[]) {
      const snapshot = blocks;
      blocks = nodes;
      log.domWrites.push('replaceChildren');
      afterDomWrite(snapshot);
    },
  } as unknown as HTMLElement;

  return { editor, log, blocks: () => blocks.map(block => block.textContent) };
}

// ─── splitArenaEditorLines ───────────────────────────────────────────────────

describe('splitArenaEditorLines', () => {
  test('gives one entry per line and keeps blank lines, indentation and tabs', () => {
    expect(splitArenaEditorLines('a\n\n  b\n\tc')).toEqual(['a', '', '  b', '\tc']);
  });

  test('normalizes CRLF and lone CR line endings', () => {
    expect(splitArenaEditorLines('a\r\nb\rc')).toEqual(['a', 'b', 'c']);
  });
});

// ─── editorEndsWithLines ─────────────────────────────────────────────────────

describe('editorEndsWithLines', () => {
  test('matches the last paragraphs, with or without one trailing empty paragraph', () => {
    const plain = createFakeEditor({ initial: ['x', 'a', 'b'] });
    const trailing = createFakeEditor({ initial: ['x', 'a', 'b', ''] });
    expect(editorEndsWithLines(plain.editor, ['a', 'b'])).toBe(true);
    expect(editorEndsWithLines(trailing.editor, ['a', 'b'])).toBe(true);
  });

  test('rejects a different tail, a shorter document and a missing blank line', () => {
    const fake = createFakeEditor({ initial: ['x', 'a', 'b'] });
    expect(editorEndsWithLines(fake.editor, ['x', 'a'])).toBe(false);
    expect(editorEndsWithLines(fake.editor, ['q', 'x', 'a', 'b'])).toBe(false);
    expect(editorEndsWithLines(fake.editor, ['a', '', 'b'])).toBe(false);
  });

  test('counts a trailing blank line of the text as part of the tail', () => {
    const fake = createFakeEditor({ initial: ['a', ''] });
    expect(editorEndsWithLines(fake.editor, ['a', ''])).toBe(true);
  });
});

// ─── insertTextIntoArenaEditor: what must never be inserted ──────────────────

describe('insertTextIntoArenaEditor refuses whitespace-only text', () => {
  test('never touches the editor, because ProseMirror would read it as an Enter key press', async () => {
    for (const text of ['', '   ', '\n', ' \n\t \r\n']) {
      const fake = createFakeEditor({ initial: ['kept'] });
      const result = await insertTextIntoArenaEditor(fake.editor, text);
      expect(result.inserted).toBe(false);
      expect(result.reason).toContain('whitespace-only');
      expect(fake.blocks()).toEqual(['kept']);
      expect(fake.log.focusCalls).toBe(0);
      expect(fake.log.domWrites).toEqual([]);
      expect(fake.log.execCalls).toEqual([]);
    }
  });
});

// ─── insertTextIntoArenaEditor: the DOM write ────────────────────────────────

describe('insertTextIntoArenaEditor writing paragraphs into the DOM', () => {
  test('fills an empty composer with one paragraph per line, blank lines and indentation intact', async () => {
    const fake = createFakeEditor();
    const result = await insertTextIntoArenaEditor(fake.editor, '{\n  "a": 1,\n\n\tindented\nunicode: ñ 日本語 😀');

    expect(result).toEqual({ inserted: true, method: 'dom' });
    expect(fake.blocks()).toEqual(['{', '  "a": 1,', '', '\tindented', 'unicode: ñ 日本語 😀']);
    expect(fake.log.domWrites).toEqual(['replaceChildren']);
    expect(fake.log.execCalls).toEqual([]);
  });

  test('appends after what the user already typed, separated by a blank line', async () => {
    const fake = createFakeEditor({ initial: ['already typed'] });
    const result = await insertTextIntoArenaEditor(fake.editor, 'first\nsecond');

    expect(result).toEqual({ inserted: true, method: 'dom' });
    expect(fake.blocks()).toEqual(['already typed', '', 'first', 'second']);
    expect(fake.log.domWrites).toEqual(['append']);
  });

  test('replaces blank placeholder paragraphs instead of appending after them', async () => {
    const fake = createFakeEditor({ initial: ['', ''] });
    await insertTextIntoArenaEditor(fake.editor, 'only line');

    expect(fake.blocks()).toEqual(['only line']);
    expect(fake.log.domWrites).toEqual(['replaceChildren']);
  });

  test('turns CRLF text into one paragraph per line', async () => {
    const fake = createFakeEditor();
    await insertTextIntoArenaEditor(fake.editor, 'a\r\nb\r\n\r\nc');

    expect(fake.blocks()).toEqual(['a', 'b', '', 'c']);
  });

  test('focuses the editor and puts the caret at the end of it', async () => {
    const fake = createFakeEditor();
    await insertTextIntoArenaEditor(fake.editor, 'caret');

    expect(fake.log.focusCalls).toBeGreaterThanOrEqual(1);
    expect(fake.log.selectionsPlaced).toBe(1);
  });

  test('accepts the empty paragraph ProseMirror may add after the inserted ones', async () => {
    const fake = createFakeEditor({ onDomWrite: 'keep-with-trailing-paragraph' });
    const result = await insertTextIntoArenaEditor(fake.editor, 'a\nb');

    expect(result).toEqual({ inserted: true, method: 'dom' });
    expect(fake.blocks()).toEqual(['a', 'b', '']);
    expect(fake.log.execCalls).toEqual([]);
  });

  test('inserts a long multi-line text in one write', async () => {
    const fake = createFakeEditor();
    const lines = Array.from({ length: 2000 }, (_, index) => `line ${index} ${'x'.repeat(80)}`);
    const result = await insertTextIntoArenaEditor(fake.editor, lines.join('\n'));

    expect(result).toEqual({ inserted: true, method: 'dom' });
    expect(fake.blocks()).toEqual(lines);
    expect(fake.log.domWrites).toEqual(['replaceChildren']);
  });
});

// ─── insertTextIntoArenaEditor: the editor refuses the DOM write ─────────────

describe('insertTextIntoArenaEditor when ProseMirror reverts the DOM write', () => {
  test('falls back to the insertText command on an empty composer', async () => {
    const fake = createFakeEditor({ onDomWrite: 'revert' });
    const result = await insertTextIntoArenaEditor(fake.editor, 'A\nB');

    expect(result).toEqual({ inserted: true, method: 'exec-command' });
    expect(fake.log.execCalls).toEqual(['insertText:A\nB']);
    expect(fake.blocks()).toEqual(['A', 'B']);
  });

  test('falls back to the insertText command after existing text, with the blank-line separator', async () => {
    const fake = createFakeEditor({ initial: ['x'], onDomWrite: 'revert' });
    const result = await insertTextIntoArenaEditor(fake.editor, 'A\nB');

    expect(result).toEqual({ inserted: true, method: 'exec-command' });
    expect(fake.log.execCalls).toEqual(['insertText:\n\nA\nB']);
    expect(fake.blocks()).toEqual(['x', '', 'A', 'B']);
  });

  test('reports failure when the command is rejected too, and leaves the content as it was', async () => {
    const fake = createFakeEditor({ initial: ['x'], onDomWrite: 'revert', execCommand: 'reject' });
    const result = await insertTextIntoArenaEditor(fake.editor, 'A');

    expect(result.inserted).toBe(false);
    expect(result.reason).toContain('rejected both');
    expect(fake.blocks()).toEqual(['x']);
  });

  test('reports failure when the command is accepted but the text never shows up', async () => {
    const fake = createFakeEditor({ initial: ['x'], onDomWrite: 'revert', execCommand: 'drop' });
    const result = await insertTextIntoArenaEditor(fake.editor, 'A');

    expect(result.inserted).toBe(false);
    expect(result.reason).toContain('dropped the text');
    expect(fake.blocks()).toEqual(['x']);
  });

  test('does not take an unchanged composer for a success when it already ended with the same text', async () => {
    const fake = createFakeEditor({ initial: ['same'], onDomWrite: 'revert', execCommand: 'drop' });
    const result = await insertTextIntoArenaEditor(fake.editor, 'same');

    expect(result.inserted).toBe(false);
    expect(result.reason).toContain('dropped the text');
    expect(fake.blocks()).toEqual(['same']);
  });
});

describe('insertTextIntoArenaEditor when ProseMirror rewrites the DOM write', () => {
  test('does not insert a second time on top of whatever the editor kept', async () => {
    const fake = createFakeEditor({ initial: ['x'], onDomWrite: 'rewrite' });
    const result = await insertTextIntoArenaEditor(fake.editor, 'A\nB');

    expect(result.inserted).toBe(false);
    expect(result.reason).toContain('rewrote');
    expect(fake.log.execCalls).toEqual([]);
    expect(fake.blocks()).toEqual(['something else']);
  });
});
