import React, { useEffect, useRef, useState } from 'react'
import { Box, Text } from '../../ink.js'
import { Spinner } from '../../components/Spinner.js'
import { getMasterSessionSource, getOrCreateMasterSessionSource, listMasterSessionSources, removeMasterSessionSource } from '../../services/webRelay/session/MasterSessionRegistry.js'
import { openMasterSessionSource } from '../../services/webRelay/session/MasterSessionController.js'
import { sendMasterSessionPrompt } from '../../services/webRelay/session/MasterSessionConversation.js'
import { closeMasterSession, SessionBroker } from '../../services/webRelay/session/SessionBroker.js'
import { parseMasterSessionAddArgs } from '../../services/webRelay/session/masterSessionArgs.js'

type Props = {
  args: string
  onComplete: (message?: string) => void
}

export function MasterSessionManager({ args, onComplete }: Props) {
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const didComplete = useRef(false)

  useEffect(() => {
    let cancelled = false
    const run = async () => {
      try {
        const [action, ...rest] = args.trim().split(/\s+/).filter(Boolean)
        if (action === 'add') {
          const addArgs = args.trim().slice('add'.length).trim()
          const { name, platformId } = parseMasterSessionAddArgs(addArgs, listMasterSessionSources())
          const { source, created } = getOrCreateMasterSessionSource(name, platformId)
          let result
          try {
            result = await openMasterSessionSource(source.id, {
              resumePreviousConversation: !created,
            })
          } catch (caught) {
            const preparationError = caught instanceof Error ? caught.message : String(caught)
            let recoveryGuidance =
              `Comprueba el estado de la pestaña del perfil y vuelve a intentar con ` +
              `/mcp master-session open ${source.id}.`
            if (source.platformId === 'arena') {
              try {
                const status = await SessionBroker.getInstance().getMasterStatus(source.id)
                recoveryGuidance = status.canConverse
                  ? `Arena Direct Chat está disponible; no se detectó un bloqueo del composer. ` +
                    `La interfaz SA pudo no haber terminado de montarse. Reintenta con ` +
                    `/mcp master-session open ${source.id} o repite el comando add con ese mismo nombre.`
                  : `No se pudo confirmar que el composer de Arena esté listo. Revisa si la pestaña sigue ` +
                    `cargando o muestra un inicio de sesión/desafío; después reintenta con ` +
                    `/mcp master-session open ${source.id}.`
              } catch (statusError) {
                const statusErrorMessage = statusError instanceof Error
                  ? statusError.message
                  : String(statusError)
                recoveryGuidance += ` No se pudo comprobar el estado de Arena: ${statusErrorMessage}.`
              }
            }
            throw new Error(
              `La fuente Master Session "${source.name}" (${source.id}) quedó ${created ? 'registrada' : 'reutilizada'}, pero SuperAssistant ` +
              `no terminó de prepararse: ${preparationError}. ${recoveryGuidance} ` +
              `La fuente existente se reutilizará sin crear otro perfil.`,
            )
          }
          if (cancelled) return
          setMessage(
            `Fuente ${source.platformId} "${result.sourceName}" (${result.sourceId}) ${created ? 'registrada' : 'reutilizada'} con SuperAssistant listo en el puerto ${result.debugPort}. ` +
            `Inicia sesión en esa ventana; luego ejecuta /mcp master-session status ${result.sourceId}.`,
          )
          return
        }

        if (action === 'open' && rest[0]) {
          const result = await openMasterSessionSource(rest[0])
          if (cancelled) return
          setMessage(
            `Abierta la fuente ${getMasterSessionSource(result.sourceId).platformId} "${result.sourceName}" ` +
            `(${result.sourceId}) con SuperAssistant listo en el puerto ${result.debugPort}.`,
          )
          return
        }

        if (action === 'remove' && rest[0]) {
          const source = getMasterSessionSource(rest[0])
          await closeMasterSession(source.id)
          const removed = removeMasterSessionSource(source.id)
          if (cancelled) return
          setMessage(
            `Fuente Master Session "${removed.name}" (${removed.id}) eliminada del registro. ` +
            `Se cerró su ventana si estaba abierta; el perfil de Chrome se conserva en disco.`,
          )
          return
        }

        if (action === 'ask') {
          const request = args.trim().slice('ask'.length).trim()
          const separator = request.search(/\s/)
          if (separator < 0) {
            throw new Error('Usage: /mcp master-session ask <id> <prompt>')
          }
          const sourceId = request.slice(0, separator)
          const prompt = request.slice(separator).trim()
          if (!prompt) throw new Error('Usage: /mcp master-session ask <id> <prompt>')
          const source = getMasterSessionSource(sourceId)
          const response = await sendMasterSessionPrompt(sourceId, prompt)
          if (cancelled) return
          setMessage(`Respuesta de Master Session "${source.name}" (${source.id}):\n${response}`)
          return
        }

        if (action === 'status' && rest[0]) {
          const status = await SessionBroker.getInstance().getMasterStatus(rest[0])
          const source = listMasterSessionSources().find(item => item.id === rest[0])
          if (!source) throw new Error(`Unknown Master Session source "${rest[0]}".`)
          if (cancelled) return
          const accountState = source.platformId === 'arena' && status.canConverse
            ? 'Direct Chat disponible; autenticación no verificada'
            : status.hasValidSession ? 'cuenta autenticada' : status.reason ?? 'requiere inicio de sesión'
          setMessage(
            `${source.name} (${source.id}, ${source.platformId}): ${status.active ? 'Chrome abierto' : 'Chrome cerrado'}, ` +
            `${accountState}; ` +
            `puerto ${status.debugPort ?? source.debugPort}.`,
          )
          return
        }

        const sources = listMasterSessionSources()
        const statuses = await Promise.all(sources.map(async source => ({
          source,
          status: await SessionBroker.getInstance().getMasterStatus(source.id),
        })))
        if (cancelled) return
        setMessage(statuses.length === 0
          ? 'No hay fuentes Master Session registradas.'
          : statuses.map(({ source, status }) =>
            `${source.name} (${source.id}, ${source.platformId}): ${status.active ? 'abierta' : 'cerrada'}, ` +
            `${source.platformId === 'arena' && status.canConverse
              ? 'Direct Chat disponible; autenticación no verificada'
              : status.hasValidSession ? 'autenticada' : status.reason ?? 'requiere inicio de sesión'}, ` +
            `puerto ${status.debugPort ?? source.debugPort}`,
          ).join('\n'))
      } catch (caught) {
        if (cancelled) return
        setError(caught instanceof Error ? caught.message : String(caught))
      }
    }
    void run()
    return () => { cancelled = true }
  }, [args])

  useEffect(() => {
    if (didComplete.current) return
    if (message || error) onComplete(error ? `Error: ${error}` : message ?? '')
    if (message || error) didComplete.current = true
  }, [error, message, onComplete])

  if (error) {
    return <Box flexDirection="column" padding={1}><Text color="red">Master Session error: {error}</Text></Box>
  }
  if (message) {
    return <Box flexDirection="column" padding={1}><Text>{message}</Text></Box>
  }
  return <Box padding={1}><Spinner /><Text> Checking Master Session sources…</Text></Box>
}
