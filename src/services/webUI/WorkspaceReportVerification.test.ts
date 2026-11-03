import { describe, expect, test } from 'bun:test'
import type { CanvasBlocker } from '../collaboration/ProjectCanvasStore.js'
import {
  prepareWorkspaceReportForSentinel,
  summarizeWorkspaceVerificationStatus,
  verifyWorkspaceReportSubmission,
} from './WorkspaceReportVerification.js'

const report: CanvasBlocker = {
  id: 'B-101',
  title: 'Reporte del Workspace',
  description: 'El reporte no aparece.',
  status: 'review',
  origin: 'workspace-report',
  target: 'Componente «Reportes»',
}

describe('Workspace report verification', () => {
  test('marks the real submit and persisted report as passed', () => {
    const result = verifyWorkspaceReportSubmission(report, report, '2026-01-02T03:04:05.000Z')

    expect(result).toEqual({
      status: 'passed',
      verifiedAt: '2026-01-02T03:04:05.000Z',
      checks: [
        {
          id: 'report-submit-handler',
          status: 'passed',
          source: 'workspace-runtime',
          summary: 'La petición llegó al handler de reportes y este devolvió un informe del Workspace.',
        },
        {
          id: 'report-persistence',
          status: 'passed',
          source: 'workspace-runtime',
          summary: 'El reporte se volvió a leer del registro persistente del Lienzo.',
        },
      ],
    })
  })

  test('does not pass when the persisted record is missing or mismatched', () => {
    expect(verifyWorkspaceReportSubmission(report, undefined).status).toBe('failed')
    expect(summarizeWorkspaceVerificationStatus([{
      id: 'unsupported-check',
      status: 'inconclusive',
      source: 'workspace-runtime',
      summary: 'Sin especificación.',
    }])).toBe('inconclusive')
  })

  test('blocks Gemini review when local checks detect a credential', () => {
    const secret = 'abcdefghijklmnop123456'
    const result = prepareWorkspaceReportForSentinel(
      JSON.stringify({ description: `api_key: ${secret}` }),
    )

    expect(result.blocked).toBe(true)
    expect(result.sanitizedInput).not.toContain(secret)
  })

  test('keeps ordinary report text available for consented Sentinel review', () => {
    const input = JSON.stringify({ description: 'El indicador de estado no se actualizó.' })

    expect(prepareWorkspaceReportForSentinel(input)).toEqual({
      blocked: false,
      sanitizedInput: input,
    })
  })
})
