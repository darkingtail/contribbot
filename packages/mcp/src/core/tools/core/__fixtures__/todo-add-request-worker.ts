import { todoAdd } from '../todos.js'

// Child process for the request-idempotency race: argv = repository JSON, request_id, text.
const [repository, requestId, text] = process.argv.slice(2)
todoAdd(text!, undefined, JSON.parse(repository!), requestId)
  .then(result => console.log(JSON.stringify({ result })))
  .catch((error: unknown) => console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })))
