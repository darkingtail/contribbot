// Second reviewer process for the F5 test: rejects the given proposals through core's knowledge
// review, the same function MCP's knowledge_reject_update calls, while the API applies them.
import { rejectKnowledgeProposal } from 'contribbot-core/knowledge/review'
import { ConflictError } from 'contribbot-core/storage/errors'

const [directory, ...ids] = process.argv.slice(2)
const rejected = []
for (const id of ids) {
  try { rejectKnowledgeProposal(directory, id, 'other reviewer'); rejected.push(id) }
  catch (error) { if (!(error instanceof ConflictError)) throw error }
}
process.stdout.write(JSON.stringify({ rejected }))
