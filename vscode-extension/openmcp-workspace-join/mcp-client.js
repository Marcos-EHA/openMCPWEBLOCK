const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')

async function invokeMcpTool({
  endpoint,
  toolName,
  args,
  ClientClass = Client,
  TransportClass = StreamableHTTPClientTransport,
}) {
  const client = new ClientClass(
    { name: 'openmcp-vscode-workspace-join', version: '0.1.10' },
    { capabilities: {} },
  )
  const transport = new TransportClass(new URL(endpoint))
  try {
    await client.connect(transport)
    const result = await client.callTool({ name: toolName, arguments: args })
    const text = Array.isArray(result.content)
      ? result.content.filter(item => item?.type === 'text').map(item => item.text).join('\n')
      : ''
    if (result.isError) {
      throw new Error(text || `The Workspace MCP tool "${toolName}" failed.`)
    }
    return text || JSON.stringify(result)
  } finally {
    await client.close()
  }
}

module.exports = { invokeMcpTool }
