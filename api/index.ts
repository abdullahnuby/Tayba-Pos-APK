// Vercel function entry: vercel.json rewrites /api/(.*) -> /api/index?__path=$1
// because the [...path] catch-all only matched single-segment routes in
// production (/api/auth/setup returned Vercel 404 while /api/health worked).
import { getDb } from '../server/db.js'
import { handleRequest } from '../server/app.js'

export const config = { runtime: 'nodejs' }

export default {
  fetch(req: Request) {
    const u = new URL(req.url)
    const p = u.searchParams.get('__path')
    if (p) {
      u.pathname = `/api/${p.replace(/^\/+/, '')}`
      u.searchParams.delete('__path')
      req = new Request(u, req)
    }
    return handleRequest(getDb(), req)
  },
}
