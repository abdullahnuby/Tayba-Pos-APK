// Vercel catch-all function: every /api/* request goes to the cloud router.
import { getDb } from '../server/db'
import { handleRequest } from '../server/app'

export const config = { runtime: 'nodejs' }

export default {
  fetch(req: Request) {
    return handleRequest(getDb(), req)
  },
}
