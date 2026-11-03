const test = require('node:test')
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { Server } = require('@modelcontextprotocol/sdk/server/index.js')
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js')
const { CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js')
const { invokeMcpTool } = require('./mcp-client')

test('invokes an authenticated tool through a real Streamable HTTP MCP session', async () => {
  const transports = new Map()
  const httpServer = createServer((request, response) => {
    void (async () => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const bodyText = Buffer.concat(chunks).toString('utf8')
      const body = bodyText ? JSON.parse(bodyText) : undefined
      let transport = transports.get(request.headers['mcp-session-id'])
      if (body?.method === 'initialize') {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => `session-${Math.random()}`,
          onsessioninitialized: sessionId => transports.set(sessionId, transport),
        })
        const server = new Server(
          { name: 'workspace-mcp-test', version: '1.0.0' },
          { capabilities: { tools: {} } },
        )
        server.setRequestHandler(CallToolRequestSchema, async call => ({
          content: [{ type: 'text', text: JSON.stringify(call.params) }],
        }))
        transport.onclose = () => transports.delete(transport.sessionId)
        await server.connect(transport)
      }
      if (!transport) {
        response.writeHead(400).end('Missing MCP session')
        return
      }
      await transport.handleRequest(request, response, body)
    })().catch(error => {
      if (!response.headersSent) response.writeHead(500)
      response.end(error instanceof Error ? error.message : String(error))
    })
  })

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const address = httpServer.address()
  assert.ok(address && typeof address !== 'string')
  try {
    const result = await invokeMcpTool({
      endpoint: `http://127.0.0.1:${address.port}/mcp`,
      toolName: 'workspace_get_overview',
      args: { accessToken: 'secret-token' },
    })
    assert.deepEqual(JSON.parse(result), {
      name: 'workspace_get_overview',
      arguments: { accessToken: 'secret-token' },
    })
  } finally {
    await new Promise((resolve, reject) => {
      httpServer.close(error => error ? reject(error) : resolve())
    })
  }
})
