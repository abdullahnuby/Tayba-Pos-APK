// Fixture helper: users created through POST /api/users now start with
// must_change_pin / must_change_password set, so their first session is
// restricted to /auth/change-credential (see app.ts MUST_CHANGE_CREDENTIAL).
// Suites whose subject is something else (sales, warehouses, permissions…)
// seed their cashier/manager as someone who already completed that first
// login upgrade; this marks the fixture that way without changing the PIN
// or password the suite logs in with.
//
// Do NOT call this for the subject of a must-change test itself — those
// (security-hardening promotee, cloud-api legacy-admin, scenario2 mgr1,
// scenario5 promoted) must stay restricted until they upgrade for real.
import type { Db } from '../db'

export async function markCredentialUpgraded(db: Db, userId: string) {
  await db.query(
    'UPDATE users SET must_change_pin = false, must_change_password = false WHERE id = $1',
    [userId],
  )
}
