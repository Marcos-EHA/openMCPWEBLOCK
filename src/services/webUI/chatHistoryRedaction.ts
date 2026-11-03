import { redactSecrets } from '../teamMemorySync/secretScanner.js'
import { assessForReview } from '../webRelay/WorkspaceContextJournal.js'

/**
 * Prepares stored chat text before it leaves the process toward another model
 * (Sentinel, the orchestrator or a worker). Redaction is heuristic: it lowers
 * the risk of leaking a secret, it does not guarantee that none remains.
 */

/** Characters read from a record before redaction; bounds the regex cost. */
const SCAN_WINDOW = 4_000

// Provider-prefixed tokens are handled by redactSecrets; these cover the
// generic shapes it does not recognise.
const GENERIC_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/((?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|secret|token|passwd|password|contraseña)\s*[:=]\s*['"]?)[^\s'",;]{6,}/gi, '$1[REDACTED]'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]'],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@'],
  [/((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]'],
]

export interface SafeHistoryText {
  text: string
  /** The record held more text than was shown. */
  cut: boolean
  /** At least one value was replaced. */
  redacted: boolean
  /** The whole text was withheld because it still looked like a credential. */
  withheld: boolean
  /** Local heuristic signals, for example instruction-override-language. */
  signals: string[]
}

export function prepareHistoryText(raw: string, maxChars: number): SafeHistoryText {
  const cut = raw.length > Math.min(maxChars, SCAN_WINDOW)
  let head = raw.slice(0, SCAN_WINDOW)
  // A secret split by the window would no longer match any rule: drop the partial word.
  if (raw.length > SCAN_WINDOW) {
    const lastBreak = head.search(/\s\S*$/)
    if (lastBreak > 0) head = head.slice(0, lastBreak)
  }
  let text = redactSecrets(head)
  for (const [pattern, replacement] of GENERIC_RULES) text = text.replace(pattern, replacement)
  const review = assessForReview(text)
  if (review.severity === 'critical') {
    return {
      text: '[mensaje omitido: sigue pareciendo contener una credencial]',
      cut,
      redacted: true,
      withheld: true,
      signals: [...review.signals],
    }
  }
  return {
    text: text.slice(0, maxChars),
    cut,
    redacted: text !== head,
    withheld: false,
    signals: [...review.signals],
  }
}
