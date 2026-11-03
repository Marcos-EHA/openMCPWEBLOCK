import type {
  CanvasBlocker,
  WorkspaceReportVerification,
  WorkspaceVerificationCheck,
  WorkspaceVerificationCheckStatus,
} from '../collaboration/ProjectCanvasStore.js'
import { assessForReview } from '../webRelay/WorkspaceContextJournal.js'
import { redactSecrets } from '../teamMemorySync/secretScanner.js'

export function prepareWorkspaceReportForSentinel(input: string): {
  blocked: boolean
  sanitizedInput: string
} {
  const safety = assessForReview(input)
  const sanitizedInput = redactSecrets(input)
  const blocked = safety.severity !== 'none' || sanitizedInput !== input
  return {
    blocked,
    sanitizedInput: blocked ? '[Reporte bloqueado por el filtro local de privacidad.]' : sanitizedInput,
  }
}

export function verifyWorkspaceReportSubmission(
  report: CanvasBlocker,
  persistedReport: CanvasBlocker | undefined,
  verifiedAt = new Date().toISOString(),
): WorkspaceReportVerification {
  const checks: WorkspaceVerificationCheck[] = [
    {
      id: 'report-submit-handler',
      status: report.origin === 'workspace-report' ? 'passed' : 'failed',
      source: 'workspace-runtime',
      summary: report.origin === 'workspace-report'
        ? 'La petición llegó al handler de reportes y este devolvió un informe del Workspace.'
        : 'El handler no devolvió un informe del Workspace.',
    },
    {
      id: 'report-persistence',
      status: persistedReport?.id === report.id && persistedReport.origin === 'workspace-report'
        ? 'passed'
        : 'failed',
      source: 'workspace-runtime',
      summary: persistedReport?.id === report.id && persistedReport.origin === 'workspace-report'
        ? 'El reporte se volvió a leer del registro persistente del Lienzo.'
        : 'El reporte no pudo confirmarse en el registro persistente del Lienzo.',
    },
  ]
  return {
    status: summarizeWorkspaceVerificationStatus(checks),
    verifiedAt,
    checks,
  }
}

export function summarizeWorkspaceVerificationStatus(
  checks: WorkspaceVerificationCheck[],
): WorkspaceVerificationCheckStatus {
  if (checks.some(check => check.status === 'failed')) return 'failed'
  if (checks.length > 0 && checks.every(check => check.status === 'passed')) return 'passed'
  return 'inconclusive'
}
