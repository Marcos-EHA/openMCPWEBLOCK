/**
 * Page script that reads the visible conversation on claude.ai.
 *
 * Observed on 2026-11-02 against a live conversation: replies are marked with
 * data-testid=assistant-message (plus data-is-streaming) and user messages with
 * data-testid=user-message. The wrappers whose class contains message-row are
 * nested (an outer reply or user scope around an inner turn), so reading the
 * wrappers counted every message twice, and the old assistant markers
 * (data-testid=ai-message, .font-claude-message) no longer exist, so replies
 * were dropped. This script reads the message elements themselves, in document
 * order, and keeps only the outermost match so nothing is counted twice.
 *
 * The older markers stay in the selectors so earlier page versions still work.
 * An element without a recognised marker is skipped rather than guessed.
 */
export const CLAUDE_CONVERSATION_EXTRACTOR = `(function() {
  var USER = '[data-testid=user-message], .font-user-message';
  var ASSISTANT = '[data-testid=assistant-message], [data-testid=ai-message], .font-claude-message';
  var BODY = '.standard-markdown, .progressive-markdown';
  var ALL = USER + ', ' + ASSISTANT;

  function assistantText(el) {
    var blocks = el.querySelectorAll(BODY);
    var parts = [];
    for (var j = 0; j < blocks.length; j++) {
      var wrap = blocks[j].parentElement ? blocks[j].parentElement.closest(BODY) : null;
      if (wrap && el.contains(wrap)) continue;
      var t = (blocks[j].innerText || '').trim();
      if (t) parts.push(t);
    }
    return parts.length ? parts.join(String.fromCharCode(10, 10)) : (el.innerText || '');
  }

  var nodes = document.querySelectorAll(ALL);
  var messages = [];
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    var outer = el.parentElement ? el.parentElement.closest(ALL) : null;
    if (outer) continue;
    var role = el.matches(ASSISTANT) ? 'assistant' : 'user';
    var text = (role === 'assistant' ? assistantText(el) : (el.innerText || '')).trim();
    if (text) messages.push({role: role, text: text.slice(0, 3000)});
  }
  return JSON.stringify(messages.slice(-30));
})()`
