/**
 * Newest text elements of a conversation, found by walking the DOM backwards.
 *
 * The diagnostics only need to know whether the END of the conversation is still changing. Querying every
 * <p>/<li>/<pre>/<code> under <main> and keeping the last few (the previous approach) costs O(conversation) per sample and
 * allocates one array entry per element of a chat that can hold thousands. This walk costs O(tail).
 */

export const TAIL_TEXT_ELEMENT_SELECTOR = 'pre, code, p, li';
export const TAIL_TEXT_ELEMENT_COUNT = 12;
/**
 * Hard cap on nodes inspected per call. Walking backwards meets the <span>s of a syntax-highlighted block before the
 * <pre>/<code> that owns them, so a long code block at the end of the chat can hide the first match behind thousands of nodes.
 */
export const TAIL_SCAN_NODE_BUDGET = 4_000;

export interface TailScanOptions {
  /** How many of the newest matching elements to return (at least 1). */
  count?: number;
  /** Nodes to inspect before the walk gives up. */
  budget?: number;
}

/**
 * The newest `count` elements under `root` that match `pre, code, p, li`, in document order (oldest first). It returns exactly
 * what `Array.from(root.querySelectorAll(selector)).slice(-count)` returns, without visiting the rest of the tree.
 *
 * Two bounded degradations, both safe for change detection because the result is always a suffix of the exhaustive answer:
 * - the walk stops after `budget` nodes; if it already found some matches it returns those (fewer than `count`);
 * - if it found none, it falls back to the exhaustive query once, so a text-free tail never leaves the caller blind.
 */
export function collectTailTextElements(root: Element, options: TailScanOptions = {}): Element[] {
  const count = options.count ?? TAIL_TEXT_ELEMENT_COUNT;
  const budget = options.budget ?? TAIL_SCAN_NODE_BUDGET;
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  // Jump to the last element in document order, then walk backwards from it.
  let node: Node | null = null;
  for (let last = walker.lastChild(); last; last = walker.lastChild()) node = last;

  const found: Element[] = [];
  let inspected = 0;
  // Stepping back out of the first child lands on the root itself, hence the `node !== root` guard.
  while (node && node !== root && inspected < budget) {
    inspected++;
    if ((node as Element).matches(TAIL_TEXT_ELEMENT_SELECTOR)) {
      found.push(node as Element);
      if (found.length === count) break;
    }
    node = walker.previousNode();
  }

  if (found.length === 0 && inspected >= budget) {
    return Array.from(root.querySelectorAll(TAIL_TEXT_ELEMENT_SELECTOR)).slice(-count);
  }
  return found.reverse();
}
