import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { claimPendingTagsForUser } from '@/lib/claimPendingTags'

// POST /api/student/claim-access
// No body. Applies any Systeme.io access that arrived before this student
// signed up (webhook_logs '*_pending_signup*' rows) to the SIGNED-IN user only.
//
// Replaces /api/apply-pending-access (removed 2026-11-30). That route took
// { email, userId } from the request body, had no auth, and wrote with the
// service role: anyone could have applied another buyer's purchase to their
// own account or cleared someone's payment hold. It only failed to be
// exploitable because its query ordered by a column that doesn't exist, which
// also meant the signup/login "apply access now" step never worked.
//
// claimPendingTagsForUser is the same logic the middleware already runs on
// protected pages: idempotent (claimed_by_signup marker), never downgrades,
// and keeps the July 1 AP policy.
export async function POST() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user?.email) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 })

  try {
    const result = await claimPendingTagsForUser(user.id, user.email)
    return NextResponse.json({ claimed: result.claimed > 0, reason: result.reason ?? null })
  } catch (err) {
    console.error('[claim-access]', err)
    return NextResponse.json({ claimed: false }, { status: 500 })
  }
}
