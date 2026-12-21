// Vercel catch-all function: every /api/* request goes to the cloud router.
import { getDb } from '../server/db.js'
import { handleRequest } from '../server/app.js'

export const config = { runtime: 'nodejs' }

export default {
  fetch(req: Request) {
    return handleRequest(getDb(), req)
  },
}
