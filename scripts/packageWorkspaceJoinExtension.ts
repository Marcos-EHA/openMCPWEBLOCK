import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'

const extensionFiles = ['package.json', 'extension.js', 'join-flow.js', 'README.md']

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export async function packageWorkspaceJoinExtension(extensionDirectory: string, outputPath: string): Promise<void> {
  const packageJson = JSON.parse(readFileSync(join(extensionDirectory, 'package.json'), 'utf8')) as {
    name: string
    publisher: string
    version: string
    displayName: string
    description: string
    engines: { vscode: string }
  }
  const entries: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="json" ContentType="application/json"/>' +
      '<Default Extension="js" ContentType="application/javascript"/>' +
      '<Default Extension="md" ContentType="text/markdown"/>' +
      '<Default Extension="vsixmanifest" ContentType="text/xml"/>' +
      '</Types>',
    ),
    'extension.vsixmanifest': strToU8(
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">' +
      '<Metadata>' +
      `<Identity Language="en-US" Id="${escapeXml(packageJson.name)}" Version="${escapeXml(packageJson.version)}" Publisher="${escapeXml(packageJson.publisher)}"/>` +
      `<DisplayName>${escapeXml(packageJson.displayName)}</DisplayName>` +
      `<Description xml:space="preserve">${escapeXml(packageJson.description)}</Description>` +
      '<Categories>Other</Categories>' +
      '<Properties>' +
      `<Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(packageJson.engines.vscode)}"/>` +
      '</Properties>' +
      '</Metadata>' +
      '<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>' +
      '<Dependencies/>' +
      '<Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json"/></Assets>' +
      '</PackageManifest>',
    ),
  }
  for (const file of extensionFiles) {
    entries[`extension/${file}`] = strToU8(readFileSync(join(extensionDirectory, file), 'utf8'))
  }
  const mcpClientBundle = await Bun.build({
    entrypoints: [join(extensionDirectory, 'mcp-client.js')],
    target: 'node',
    format: 'cjs',
    packages: 'bundle',
    write: false,
  })
  if (!mcpClientBundle.success || mcpClientBundle.outputs.length !== 1) {
    throw new Error(
      `Could not bundle the Workspace MCP client: ${mcpClientBundle.logs.map(log => log.message).join('\n')}`,
    )
  }
  entries['extension/mcp-client.js'] = new Uint8Array(await mcpClientBundle.outputs[0]!.arrayBuffer())
  writeFileSync(outputPath, zipSync(entries, { level: 6 }))
}
