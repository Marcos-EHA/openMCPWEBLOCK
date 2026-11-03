import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

const root = resolve(import.meta.dir, '..')
const schemaPath = resolve(root, 'src/entrypoints/sdk/coreSchemas.ts')
const outputPath = resolve(root, 'src/entrypoints/sdk/coreTypes.generated.ts')
const source = readFileSync(schemaPath, 'utf8')
const sourceFile = ts.createSourceFile(
  schemaPath,
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
)
const schemaNames = new Set<string>()

for (const statement of sourceFile.statements) {
  if (!ts.isVariableStatement(statement) ||
    !statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
    continue
  }

  for (const declaration of statement.declarationList.declarations) {
    if (ts.isIdentifier(declaration.name) && declaration.name.text.endsWith('Schema')) {
      schemaNames.add(declaration.name.text)
    }
  }
}

const types = [...schemaNames]
  .sort()
  .map(schemaName => {
    const typeName = schemaName.slice(0, -'Schema'.length)
    return `export type ${typeName} = z.infer<ReturnType<typeof schemas.${schemaName}>>`
  })

if (types.length === 0) {
  throw new Error(`No exported SDK schemas found in ${schemaPath}.`)
}

writeFileSync(
  outputPath,
  [
    '// Generated from coreSchemas.ts by scripts/generate-sdk-types.ts.',
    "import type { z } from 'zod/v4'",
    "import type * as schemas from './coreSchemas.js'",
    '',
    ...types,
    '',
  ].join('\n'),
)

console.log(`Generated ${types.length} SDK types in ${outputPath}.`)
