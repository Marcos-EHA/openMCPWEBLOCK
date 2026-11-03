export function workspaceMCPInputSchema(
  toolName: string,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const properties = schema.properties && typeof schema.properties === 'object'
    ? schema.properties as Record<string, unknown>
    : {}
  let required = Array.isArray(schema.required)
    ? schema.required.filter((value): value is string => typeof value === 'string')
    : []
  if (toolName === 'workspace_request_join' || toolName === 'workspace_poll_join_request') {
    return schema
  }
  if (toolName === 'workspace_join') {
    return {
      ...schema,
      properties: {
        ...properties,
        pairingCode: { type: 'string', description: 'One-time invitation code generated in Workspace settings.' },
        accessToken: { type: 'string', description: 'Existing revocable Workspace token for reconnecting after a process restart.' },
      },
      required: [],
      oneOf: [
        { required: ['id', 'provider', 'displayName', 'pairingCode'] },
        { required: ['accessToken'] },
      ],
    }
  }
  if (toolName === 'workspace_list_local_conversations') {
    required = required.filter(property => property !== 'instanceId')
  } else if (toolName === 'workspace_read_linked_conversation') {
    required = []
  } else if (toolName === 'workspace_open_local_conversation') {
    required = required.filter(property =>
      property !== 'instanceId' && property !== 'conversationId')
  } else if (toolName === 'workspace_send_local_prompt') {
    required = required.filter(property =>
      property !== 'instanceId' && property !== 'conversationId' && property !== 'expectedModel')
  }
  return {
    ...schema,
    properties: {
      ...properties,
      accessToken: { type: 'string', description: 'Revocable Workspace access token returned by workspace_join.' },
    },
    required: [...required, 'accessToken'],
  }
}
