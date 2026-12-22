// Routing Middleware (runs before the filesystem, unlike rewrites):
// a shop's own domain opens its storefront at the root, while the KAYAN
// domains keep opening the POS exactly as before. The server resolves the
// host to a shop via the onlineStoreDomain setting; unknown hosts get the
// POS shell back unchanged.
import { next, rewrite } from '@vercel/functions'

export const config = { matcher: '/' }

const POS_HOSTS = new Set(['kayan-pos.vercel.app', 'tayba-pos.vercel.app', 'localhost', '127.0.0.1'])

export default function middleware(request: Request) {
  const host = new URL(request.url).hostname.toLowerCase()
  if (POS_HOSTS.has(host)) return next()
  return rewrite(new URL('/api/index?__path=shop-home', request.url))
}
