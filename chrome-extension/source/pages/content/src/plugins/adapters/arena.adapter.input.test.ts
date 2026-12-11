/**
 * Composer lookup for Arena: the TipTap/ProseMirror editor Arena renders today, the textarea of earlier
 * versions, selector fallbacks, waiting for a re-mounted composer, and the diagnostic line logged when
 * the input cannot be found.
 *
 * Bun has no DOM, so these tests use small doubles that implement only what
 * arena.adapter.selectors.ts touches. A selector the doubles do not know throws, so a change in
 * which selectors the module uses cannot slip through silently.
 *
 * Run: bun test chrome-extension/source/pages/content/src/plugins/adapters/arena.adapter.input.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  describeArenaInputCandidates,
  findArenaInput,
  findArenaInsertionPoint,
  waitForArenaInput,
} from "./arena.adapter.selectors";

// ─── DOM doubles ─────────────────────────────────────────────────────────────

interface ButtonSpec {
  label: string;
  type?: string;
  disabled?: boolean;
  parent?: unknown;
  next?: unknown;
}

const createButton = ({
  label,
  type = "button",
  disabled = false,
  parent = null,
  next = null,
}: ButtonSpec): HTMLButtonElement =>
  ({
    type,
    title: "",
    disabled,
    textContent: "",
    parentElement: parent,
    nextElementSibling: next,
    getAttribute: (name: string) => (name === "aria-label" ? label : null),
    querySelector: () => null,
    getClientRects: () => [{ width: 24, height: 24 }],
  }) as unknown as HTMLButtonElement;

const createSendButton = (): HTMLButtonElement =>
  createButton({ label: "Send message", type: "submit" });
const createAttachButton = (extra: Partial<ButtonSpec> = {}): HTMLButtonElement =>
  createButton({ label: "Add files", ...extra });

const createForm = (buttons: HTMLButtonElement[] = []): HTMLFormElement =>
  ({
    querySelectorAll: (selector: string) =>
      selector === "button" ? buttons : [],
  }) as unknown as HTMLFormElement;

interface TextareaSpec {
  name?: string;
  form?: HTMLFormElement | null;
  disabled?: boolean;
  readOnly?: boolean;
  /** false = the element has no layout box (display:none, detached, ...). */
  rendered?: boolean;
}

const createTextarea = ({
  name = "",
  form = null,
  disabled = false,
  readOnly = false,
  rendered = true,
}: TextareaSpec = {}): HTMLTextAreaElement =>
  ({
    kind: "textarea",
    tagName: "TEXTAREA",
    name,
    disabled,
    readOnly,
    closest: (selector: string) => (selector === "form" ? form : null),
    getClientRects: () => (rendered ? [{ width: 300, height: 40 }] : []),
  }) as unknown as HTMLTextAreaElement;

interface EditorSpec {
  form?: HTMLFormElement | null;
  /** Value of the contenteditable attribute; null = the attribute is absent. */
  contenteditable?: string | null;
  ariaDisabled?: boolean;
  rendered?: boolean;
  /** false = a contenteditable that is not a TipTap/ProseMirror editor. */
  prosemirror?: boolean;
}

const createEditor = ({
  form = null,
  contenteditable = "true",
  ariaDisabled = false,
  rendered = true,
  prosemirror = true,
}: EditorSpec = {}): HTMLElement =>
  ({
    kind: "editor",
    tagName: "DIV",
    prosemirror,
    contenteditable,
    getAttribute: (name: string) => {
      if (name === "contenteditable") return contenteditable;
      if (name === "aria-disabled") return ariaDisabled ? "true" : "false";
      return null;
    },
    classList: { contains: (name: string) => name === "ProseMirror" && prosemirror },
    closest: (selector: string) => (selector === "form" ? form : null),
    getClientRects: () => (rendered ? [{ width: 780, height: 32 }] : []),
  }) as unknown as HTMLElement;

interface FieldDouble {
  kind: "textarea" | "editor";
  name?: string;
  prosemirror?: boolean;
  contenteditable?: string | null;
  closest(selector: string): unknown;
}

const matchesSelector = (field: HTMLElement, selector: string): boolean => {
  const double = field as unknown as FieldDouble;
  const inForm = double.closest("form") !== null;
  const isTextarea = double.kind === "textarea";
  const hasContenteditable = !isTextarea && double.contenteditable !== null;
  switch (selector) {
    case 'form textarea[name="message"]':
      return isTextarea && inForm && double.name === "message";
    case 'textarea[name="message"]':
      return isTextarea && double.name === "message";
    case "form .ProseMirror[contenteditable]":
      return inForm && hasContenteditable && double.prosemirror === true;
    case 'form textarea, form [contenteditable="true"]':
      return inForm && (isTextarea || double.contenteditable === "true");
    case "textarea":
      return isTextarea;
    case "[contenteditable]":
      return hasContenteditable;
    default:
      throw new Error(`Unexpected selector in test double: ${selector}`);
  }
};

/** The array is read on every query, so a test can mount a field later by pushing to it. */
const createDocument = (fields: HTMLElement[]): Document =>
  ({
    querySelectorAll: (selector: string) =>
      fields.filter((field) => matchesSelector(field, selector)),
  }) as unknown as Document;

/** isVisibleArenaElement reads window.getComputedStyle and document.hidden, so both exist for the duration of a test. */
const withDomGlobals = async <T>(
  body: () => T | Promise<T>,
  { tabHidden = false }: { tabHidden?: boolean } = {},
): Promise<T> => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    "document",
  );
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: {
      ...(globalThis as any).window,
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: { hidden: tabHidden },
  });
  try {
    return await body();
  } finally {
    if (originalWindow)
      Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (originalDocument)
      Object.defineProperty(globalThis, "document", originalDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
};

/** The hidden reCAPTCHA field that is the only <textarea> on Arena's pages today. */
const createRecaptchaTextarea = () =>
  createTextarea({ name: "g-recaptcha-response", rendered: false });

// ─── findArenaInput: textarea composer (earlier versions of the page) ────────

describe("findArenaInput with a textarea composer", () => {
  test('prefers the composer textarea named "message" inside a form', () =>
    withDomGlobals(() => {
      const composer = createTextarea({
        name: "message",
        form: createForm([createSendButton()]),
      });
      const feedback = createTextarea({ name: "feedback", form: createForm() });
      expect(findArenaInput(createDocument([feedback, composer]))).toBe(
        composer,
      );
    }));

  test('falls back to a "message" textarea that is not inside a form', () =>
    withDomGlobals(() => {
      const composer = createTextarea({ name: "message" });
      expect(findArenaInput(createDocument([composer]))).toBe(composer);
    }));

  test("falls back to a renamed form textarea only when its form has a send button", () =>
    withDomGlobals(() => {
      const renamed = createTextarea({
        name: "prompt",
        form: createForm([createSendButton()]),
      });
      const unrelated = createTextarea({ name: "comment", form: createForm() });
      expect(findArenaInput(createDocument([unrelated, renamed]))).toBe(
        renamed,
      );
      expect(findArenaInput(createDocument([unrelated]))).toBeUndefined();
    }));

  test("skips disabled, read-only and unrendered textareas", () =>
    withDomGlobals(() => {
      const form = createForm([createSendButton()]);
      const textareas = [
        createTextarea({ name: "message", form, disabled: true }),
        createTextarea({ name: "message", form, readOnly: true }),
        createTextarea({ name: "message", form, rendered: false }),
      ];
      expect(findArenaInput(createDocument(textareas))).toBeUndefined();
    }));

  test("does not guess another textarea while the named composer exists but is not usable", () =>
    withDomGlobals(() => {
      const busyComposer = createTextarea({
        name: "message",
        form: createForm([createSendButton()]),
        disabled: true,
      });
      const messageEditor = createTextarea({
        name: "edit",
        form: createForm([createSendButton()]),
      });
      expect(
        findArenaInput(createDocument([busyComposer, messageEditor])),
      ).toBeUndefined();
    }));

  test("treats an unrendered textarea as usable while the tab is in the background", () =>
    withDomGlobals(
      () => {
        const composer = createTextarea({
          name: "message",
          form: createForm([createSendButton()]),
          rendered: false,
        });
        expect(findArenaInput(createDocument([composer]))).toBe(composer);
      },
      { tabHidden: true },
    ));
});

// ─── findArenaInput: TipTap/ProseMirror composer (Arena today) ───────────────

describe("findArenaInput with a TipTap composer", () => {
  test("finds the editor when the page's only textarea is the hidden reCAPTCHA field", () =>
    withDomGlobals(() => {
      const composer = createEditor({ form: createForm([createAttachButton()]) });
      expect(
        findArenaInput(createDocument([createRecaptchaTextarea(), composer])),
      ).toBe(composer);
    }));

  test("takes a lone editor for the composer even when its form shows no buttons yet", () =>
    withDomGlobals(() => {
      const composer = createEditor({ form: createForm() });
      expect(findArenaInput(createDocument([composer]))).toBe(composer);
    }));

  test("with several editors, picks the one whose form can attach files", () =>
    withDomGlobals(() => {
      const messageEditor = createEditor({ form: createForm() });
      const composer = createEditor({ form: createForm([createAttachButton()]) });
      expect(findArenaInput(createDocument([messageEditor, composer]))).toBe(
        composer,
      );
      expect(findArenaInput(createDocument([composer, messageEditor]))).toBe(
        composer,
      );
    }));

  test("with several editors and no composer controls, finds nothing rather than guessing", () =>
    withDomGlobals(() => {
      const first = createEditor({ form: createForm() });
      const second = createEditor({ form: createForm() });
      expect(findArenaInput(createDocument([first, second]))).toBeUndefined();
    }));

  test("reports a locked composer as not usable instead of typing into another editor", () =>
    withDomGlobals(() => {
      const messageEditor = createEditor({ form: createForm() });
      const lockedByAttribute = createEditor({
        form: createForm([createAttachButton()]),
        contenteditable: "false",
      });
      expect(
        findArenaInput(createDocument([messageEditor, lockedByAttribute])),
      ).toBeUndefined();

      const lockedByAria = createEditor({
        form: createForm([createAttachButton()]),
        ariaDisabled: true,
      });
      expect(
        findArenaInput(createDocument([messageEditor, lockedByAria])),
      ).toBeUndefined();
    }));

  test("does not fall through to the renamed-field fallback while an editor exists", () =>
    withDomGlobals(() => {
      const lockedComposer = createEditor({
        form: createForm([createAttachButton()]),
        ariaDisabled: true,
      });
      const renamed = createTextarea({
        name: "prompt",
        form: createForm([createSendButton()]),
      });
      expect(
        findArenaInput(createDocument([lockedComposer, renamed])),
      ).toBeUndefined();
    }));

  test("skips an unrendered editor, but accepts it while the tab is in the background", async () => {
    const unrendered = createEditor({
      form: createForm([createAttachButton()]),
      rendered: false,
    });
    await withDomGlobals(() => {
      expect(findArenaInput(createDocument([unrendered]))).toBeUndefined();
    });
    await withDomGlobals(
      () => {
        expect(findArenaInput(createDocument([unrendered]))).toBe(unrendered);
      },
      { tabHidden: true },
    );
  });

  test("falls back to an editor that lost its ProseMirror class when its form can attach files", () =>
    withDomGlobals(() => {
      const renamed = createEditor({
        form: createForm([createAttachButton()]),
        prosemirror: false,
      });
      const stray = createEditor({ form: createForm(), prosemirror: false });
      expect(findArenaInput(createDocument([stray, renamed]))).toBe(renamed);
      expect(findArenaInput(createDocument([stray]))).toBeUndefined();
    }));

  test("ignores a contenteditable that is outside a form", () =>
    withDomGlobals(() => {
      const outside = createEditor({ form: null });
      expect(findArenaInput(createDocument([outside]))).toBeUndefined();
    }));
});

// ─── findArenaInsertionPoint ─────────────────────────────────────────────────

describe("findArenaInsertionPoint with a TipTap composer", () => {
  test("anchors the control right after the Add files button", () =>
    withDomGlobals(() => {
      const container = { id: "actions" };
      const modeButton = { id: "mode" };
      const attach = createAttachButton({ parent: container, next: modeButton });
      const composer = createEditor({
        form: createForm([attach, createButton({ label: "Mode" })]),
      });
      expect(findArenaInsertionPoint(createDocument([composer]))).toEqual({
        container,
        insertBefore: modeButton,
      });
    }));

  test("has no insertion point while the composer is missing", () =>
    withDomGlobals(() => {
      expect(
        findArenaInsertionPoint(createDocument([createRecaptchaTextarea()])),
      ).toBeNull();
    }));
});

// ─── waitForArenaInput ───────────────────────────────────────────────────────

describe("waitForArenaInput", () => {
  test("resolves immediately when the composer is already mounted", () =>
    withDomGlobals(async () => {
      const composer = createEditor({ form: createForm([createAttachButton()]) });
      const found = await waitForArenaInput(1000, {
        doc: createDocument([composer]),
        pollMs: 5,
      });
      expect(found).toBe(composer);
    }));

  test("picks the composer up as soon as Arena mounts it", () =>
    withDomGlobals(async () => {
      const mounted: HTMLElement[] = [];
      const composer = createEditor({ form: createForm([createAttachButton()]) });
      setTimeout(() => mounted.push(composer), 30);
      const found = await waitForArenaInput(2000, {
        doc: createDocument(mounted),
        pollMs: 5,
      });
      expect(found).toBe(composer);
    }));

  test("waits for a locked composer to unlock", () =>
    withDomGlobals(async () => {
      const state = { locked: true };
      const form = createForm([createAttachButton()]);
      const composer = createEditor({ form });
      const original = composer.getAttribute.bind(composer);
      composer.getAttribute = (name: string) =>
        name === "aria-disabled" && state.locked ? "true" : original(name);
      setTimeout(() => {
        state.locked = false;
      }, 30);
      const found = await waitForArenaInput(2000, {
        doc: createDocument([composer]),
        pollMs: 5,
      });
      expect(found).toBe(composer);
    }));

  test("gives up with undefined once the timeout has passed", () =>
    withDomGlobals(async () => {
      const startedAt = Date.now();
      const found = await waitForArenaInput(60, {
        doc: createDocument([]),
        pollMs: 5,
      });
      expect(found).toBeUndefined();
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(50);
      expect(Date.now() - startedAt).toBeLessThan(2000);
    }));

  test("does not wait at all when the timeout is zero", () =>
    withDomGlobals(async () => {
      const startedAt = Date.now();
      expect(
        await waitForArenaInput(0, { doc: createDocument([]), pollMs: 50 }),
      ).toBeUndefined();
      expect(Date.now() - startedAt).toBeLessThan(40);
    }));
});

// ─── describeArenaInputCandidates ────────────────────────────────────────────

describe("describeArenaInputCandidates", () => {
  test("says so when the page has no text field at all", () =>
    withDomGlobals(() => {
      expect(describeArenaInputCandidates(createDocument([]))).toBe(
        "the page has no <textarea> or contenteditable field",
      );
    }));

  test("lists every textarea with the traits that decide whether it is usable", () =>
    withDomGlobals(() => {
      const form = createForm([createSendButton()]);
      const text = describeArenaInputCandidates(
        createDocument([
          createTextarea({ name: "message", form }),
          createTextarea({ disabled: true, rendered: false }),
        ]),
      );
      expect(text).toContain('textarea #0 name="message" in form visible');
      expect(text).toContain("textarea #1 unnamed no form hidden disabled");
    }));

  test("lists the editors too, so a failure shows what Arena rendered instead of a textarea", () =>
    withDomGlobals(() => {
      const text = describeArenaInputCandidates(
        createDocument([
          createRecaptchaTextarea(),
          createEditor({ form: createForm() }),
          createEditor({ prosemirror: false, contenteditable: "false", ariaDisabled: true, rendered: false }),
        ]),
      );
      expect(text).toContain('textarea #0 name="g-recaptcha-response" no form hidden');
      expect(text).toContain('editor #0 ProseMirror contenteditable="true" in form visible');
      expect(text).toContain(
        'editor #1 plain contenteditable="false" aria-disabled no form hidden',
      );
    }));
});
