import { getDb, query } from '../db/client'
import type { User } from '../types'
import { localRateLimit } from '../security'
import { verifyPin } from '../api/shared'

export async function loginWithPin(username:string,pin:string):Promise<User|null>{
  const normalizedUsername=username.trim().toLowerCase()
  const rate=localRateLimit(`login:${normalizedUsername}`,5,60_000)
  if(!rate.ok) throw new Error('محاولات كثيرة، حاول بعد قليل')
  if(!normalizedUsername||!/^\d{4}$/.test(pin)) return null

  const db=await getDb()
  const row=query<{
    id:string
    username:string
    pin_hash:string
    name:string
    role:User['role']
    active:number
  }>(
    db,
    'SELECT id,username,pin_hash,name,role,active FROM users WHERE lower(username)=? AND active=1',
    [normalizedUsername],
  )[0]

  if(!row) return null
  if(!(await verifyPin(pin,row.pin_hash||''))) return null

  return {
    id:row.id,
    username:row.username,
    name:row.name,
    role:row.role,
    active:!!row.active,
  }
}
