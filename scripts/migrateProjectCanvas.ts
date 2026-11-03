import {
  migrateLegacyProjectDocuments,
  previewLegacyProjectDocuments,
} from '../src/services/collaboration/ProjectCanvasStore.js'

const result = process.argv.includes('--apply')
  ? await migrateLegacyProjectDocuments()
  : await previewLegacyProjectDocuments()
console.log(JSON.stringify(result, null, 2))
