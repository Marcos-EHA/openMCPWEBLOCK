import React, { useEffect, useRef, useState } from 'react'
import { Box, Text } from '../../ink.js'
import { Spinner } from '../../components/Spinner.js'
import { getMasterSessionSource, getOrCreateMasterSessionSource, listMasterSessionSources, removeMasterSessionSource, resetMasterSessionProfile } from '../../services/webRelay/session/MasterSessionRegistry.js'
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
              created
                ? `El perfil de Chrome se conserva porque la ventana puede seguir abierta. ` +
                  `Reintenta con /mcp master-session open ${source.id}; si quieres borrar sus datos, ` +
                  `usa /mcp master-session reset ${source.id}.`
                : `Comprueba el estado de la pestaña del perfil y vuelve a intentar con ` +
                  `/mcp master-session open ${source.id}. Si el problema persiste, ` +
                  `usa /mcp master-session reset ${source.id} para limpiar credenciales.`
            if (source.platformId === 'arena' || source.platformId === 'useai') {
              try {
                const status = await SessionBroker.getInstance().getMasterStatus(source.id)
                const platformName = source.platformId === 'arena' ? 'Arena Direct Chat' : 'Use AI'
                recoveryGuidance += status.canConverse
                  ? ` ${platformName} está disponible; no se detectó un bloqueo del composer. ` +
                    `La interfaz SA pudo no haber terminado de montarse. Reintenta con ` +
                    `/mcp master-session open ${source.id}.`
                  : ` No se pudo confirmar que el composer de ${platformName} esté listo. Revisa si la pestaña sigue ` +
                    `cargando o muestra un inicio de sesión/desafío; después reintenta con ` +
                    `/mcp master-session open ${source.id}.`
              } catch (statusError) {
                const statusErrorMessage = statusError instanceof Error
                  ? statusError.message
                  : String(statusError)
                recoveryGuidance += ` No se pudo comprobar el estado de ${source.platformId}: ${statusErrorMessage}.`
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
            `${result.canConverse
              ? source.platformId === 'useai'
                ? 'El composer de Use AI está disponible; la autenticación no se verifica.'
                : 'Arena Direct Chat está disponible; la autenticación no se verifica por cookies.'
              : 'Inicia sesión en esa ventana si la plataforma lo requiere.'} ` +
            `Consulta /mcp master-session status ${result.sourceId} para verificarla.`,
          )
          return
        }

        if (action === 'open' && rest[0]) {
          const sourceId = rest[0]
          const source = getMasterSessionSource(sourceId)
          const result = await openMasterSessionSource(sourceId)
          if (cancelled) return

          // Smart post-open check: if the session opened but has no valid auth,
          // inform the user about reset as a recovery option
          let statusHint = ''
          if (!result.authenticated && !result.canConverse) {
            statusHint = ` No se detectó sesión válida. Si ves credenciales de un intento anterior fallido, ` +
              `usa /mcp master-session reset ${sourceId} para limpiar el perfil y empezar de cero.`
          }
          setMessage(
            `Abierta la fuente ${source.platformId} "${result.sourceName}" ` +
            `(${result.sourceId}) con SuperAssistant listo en el puerto ${result.debugPort}.${statusHint}`,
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
            `Se cerró su ventana si estaba abierta y se borró su perfil de Chrome del disco.`,
          )
          return
        }

        if (action === 'reset' && rest[0]) {
          const source = getMasterSessionSource(rest[0])
          await closeMasterSession(source.id)
          const reset = resetMasterSessionProfile(source.id)
          if (cancelled) return
          setMessage(
            `Perfil de Chrome de "${reset.name}" (${reset.id}) limpiado. ` +
            `Se conserva en el registro (${reset.platformId} :${reset.debugPort}). ` +
            `Abre con /mcp master-session open ${reset.id} para iniciar sesión de nuevo.`,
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
          const accountState = source.platformId === 'useai' && status.canConverse
            ? 'composer disponible; autenticación no verificada'
            : source.platformId === 'arena' && status.canConverse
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
            `${source.platformId === 'useai' && status.canConverse
              ? 'composer disponible; autenticación no verificada'
              : source.platformId === 'arena' && status.canConverse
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
