/**
 * Tells a LIVE tool call apart from protocol text that merely QUOTES or REPLAYS one.
 *
 * Why this exists: results injected by the extension are wrapped in `<function_result ...>` and the
 * cross-model handoff rewrites old calls into `"type":"historical_call_start"`. Those blocks must never
 * be rendered or auto-executed as calls. A plain substring test (`text.includes('<function_result')`)
 * is not enough, because a perfectly live call can legitimately MENTION those markers inside a parameter
 * value (for example an edit_file call that patches this very guard). Such calls were silently dropped.
 *
 * The rule is order based. A live call announces itself first (`function_call_start`, `<function_calls>`
 * or `<invoke>`); a result wrapper or a neutralised historical block announces itself first with its own
 * marker. Whichever structural marker comes first decides what the block is. Inside JSON string values
 * quotes are escaped (`\"type\"`), so a parameter that merely contains the text of a marker cannot match
 * the structural `"type": "..."` patterns below.
 *
 * Pure function: no DOM, no window, safe to unit-test.
 */

/** First structural token of a live call (JSONL or XML flavour). */
const LIVE_CALL_MARKER = /['"]type['"]\s*:\s*['"]function_call_start['"]|<function_calls[\s>]|<invoke[\s>]/i;

/**
 * First structural token of protocol text that is NOT a live call:
 *  - `<function_result ...>` / `</function_result>` wrapper emitted by the extension,
 *  - `"type":"historical_call_*"` lines produced by sanitizeTextForCrossModelHandoff (prefix match so a
 *    block truncated in the middle of the marker is still recognised),
 *  - bracketed historical labels (`[HISTÓRICO function_result`, `[HISTORIAL_FUNCTION_RESULT`, ...).
 */
const QUOTED_PROTOCOL_MARKER =
  /<function_result[\s>]|<\/function_result\s*>|['"]type['"]\s*:\s*['"]historical_|\[HIST[OÓ]RICO\s+function_result|\[\/?HISTORIAL_FUNCTION_(?:RESULT|CALLS)|\[\/?HISTORIAL_INVOKE/i;

/**
 * @returns true when `text` is a result wrapper / historical replay / quoted example that must be
 * ignored, false when it is a live call or has no protocol markers at all.
 */
export const isQuotedProtocolBlock = (text: string | null | undefined): boolean => {
  if (!text) return false;
  const quotedAt = text.search(QUOTED_PROTOCOL_MARKER);
  if (quotedAt === -1) return false;
  const liveAt = text.search(LIVE_CALL_MARKER);
  return liveAt === -1 || quotedAt < liveAt;
};
