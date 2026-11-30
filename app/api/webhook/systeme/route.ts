import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendPreSignupWelcome } from '@/lib/email/sendPreSignupWelcome'
import { isPostCutoffAPProfile, isPostCutoffAPNow } from '@/lib/apKlaroPolicy'
import { DEFAULT_AP_COACH_ID } from '@/lib/coaches'

// ─── Systeme.io Webhook Handler (LIVE endpoint) ─────────────────────────────
//
// URL: /api/webhook/systeme?secret=<WEBHOOK_SECRET from Vercel env; never commit it>
//
// Handles both Systeme.io payload formats:
//   Format A: { contact: { email }, tag: { name }, event_type }
//   Format B: { email, tag, data: { tag: { name }, contact: { email } } }
//
// Supported tags:
//   TOPIS-Student              → enroll as TOPIS (group-paced, no coach assigned)
//   TOPIS-[N]-UNSETTLED        → suspend access
//   TOPIS-[N]-2nd-Pay-Settled  → restore access
//   TOPIS-[N]-Full-Payment     → full access
//   Accel-Enrolled             → enroll in Accelerator Program
//   Accel-Full-Payment / AP | PAYMENT | FULLY_PAID → AP full access
//   AP | PAYMENT | PAY_n       → installment settled, lift suspension
//   AP|TOPIS overdue/unsettled family → suspend on add, restore on remove
//     (AP | PAYMENT | OVERDUE, Unsettled - AP, Accel-Unsettled-[N],
//      TOPIS | PAYMENT | OVERDUE, TOPIS [N] Overdue)
//   Klaro-tier1/tier2/tier3    → set tier access
//   KLARO-FULLPAY              → full_access (legacy)
//   KLARO-ENROLLED             → enrolled (legacy)
// ─────────────────────────────────────────────────────────────────────────────


// Normalize Systeme.io tag names to a canonical form.
// Handles: "TOPIS | Student", "TOPIS 77 Student", "TOPIS-Student", "TOPIS  -  Student"
// All separators (spaces, pipes, dashes, underscores) collapse to single dashes.
function normalizeTag(tagName: string): string {
  return tagName
    .replace(/[\s|_]+/g, '-')   // spaces, pipes, underscores → dash
    .replace(/-+/g, '-')        // collapse multiple dashes
    .replace(/^-|-$/g, '')      // trim leading/trailing dashes
    .trim()
}

function extractBatchNumber(tagName: string): number | null {
  const normalized = normalizeTag(tagName)
  // Find any 2-3 digit number in the tag (the batch number)
  const match = normalized.match(/(?:^|-)(\d{2,3})(?:-|$)/)
  if (match) {
    const num = parseInt(match[1])
    if (!isNaN(num)) return num
  }
  return null
}

function detectTopisTag(tagName: string) {
  const t = normalizeTag(tagName)
  return {
    // TOPIS-Student, TOPIS-77-Student, TOPIS-Student-77, etc.
    isStudent:   /^TOPIS(-\d+)?-Student(-\d+)?$/i.test(t),
    isUnsettled: /^TOPIS-\d+-UNSETTLED$/i.test(t) || /^TOPIS-UNSETTLED-\d+$/i.test(t),
    is2ndPay:    /^TOPIS-\d+-2nd-Pay-Settled$/i.test(t) || /^TOPIS-2nd-Pay-Settled-\d+$/i.test(t),
    // Two eras of tag. Old funnel: TOPIS-79-Full-Payment. 2026 tag policy:
    // "TOPIS | 79 | PAYMENT | FULLY_PAID", which normalizeTag turns into
    // TOPIS-79-PAYMENT-FULLY-PAID (underscores collapse to dashes too). The
    // policy form matched NOTHING until 2026-08-25, so every fully-paid TOPIS
    // student tagged under the new scheme silently stayed on "enrolled".
    isFullPay:   /^TOPIS-\d+-Full-Payment$/i.test(t) || /^TOPIS-Full-Payment-\d+$/i.test(t) ||
                 /^TOPIS-\d+-PAYMENT-FULLY-PAID$/i.test(t) || /^TOPIS-PAYMENT-FULLY-PAID$/i.test(t),
    batchNumber: extractBatchNumber(tagName),
  }
}

function isAccelTag(tagName: string): boolean {
  const t = normalizeTag(tagName)
  return /^Accel-Enrolled$/i.test(t) || /^Accelerator-Enrolled$/i.test(t) || /^Accelerator-Program$/i.test(t)
}

// ── Payment-delinquency tag family ───────────────────────────────────────────
// "Overdue" and "Unsettled" are synonyms across two generations of Systeme.io
// tag naming; Systeme applies both families to the same missed-installment
// event. We treat any of them as one status. Deliberately excluded:
// "Unsettled - Business Advisor" (separate BA product — never gates KLARO
// on its own; delinquent-BA students also carry Unsettled - AP when their
// AP is behind).
function isDelinquencyTag(tagName: string): boolean {
  const t = normalizeTag(tagName)
  return (
    /^AP-PAYMENT-OVERDUE$/i.test(t) ||        // AP | PAYMENT | OVERDUE
    /^Unsettled-AP$/i.test(t) ||              // Unsettled - AP
    /^Accel-Unsettled-\d+$/i.test(t) ||       // Accel-Unsettled-29 (cohort form)
    /^TOPIS-PAYMENT-OVERDUE$/i.test(t) ||     // TOPIS | PAYMENT | OVERDUE
    /^TOPIS-\d+-Overdue$/i.test(t)            // TOPIS 78 Overdue (space form)
  )
}

// ── AP payment tags ──────────────────────────────────────────────────────────
// Accel-Full-Payment / AP | PAYMENT | FULLY_PAID → upgrade to full_access.
// AP | PAYMENT | PAY_n (an installment settled) → lift any suspension and
// advance the installment schedule (AP plan = 2 payments, 30 days apart).
function detectApPaymentTag(tagName: string) {
  const t = normalizeTag(tagName)
  const inst = t.match(/^AP-PAYMENT-PAY-(\d+)$/i)
  return {
    isFullPaid:
      /^Accel-Full-Payment(-\d+)?$/i.test(t) || /^AP-PAYMENT-FULLY-PAID$/i.test(t),
    installmentNum: inst ? parseInt(inst[1], 10) : null,
  }
}

// TOPIS | 77 | PAYMENT | PAY_n → installment settled (TOPIS plan = 3 payments).
function detectTopisInstallment(tagName: string): number | null {
  const t = normalizeTag(tagName)
  const m = t.match(/^TOPIS-\d+-PAYMENT-PAY-(\d+)$/i) || t.match(/^TOPIS-PAYMENT-PAY-(\d+)$/i)
  return m ? parseInt(m[1], 10) : null
}

export async function POST(request: NextRequest) {
  try {
    // ── 1. Verify webhook secret ─────────────────────────────────
    const secret = request.nextUrl.searchParams.get('secret')
    const expectedSecret = process.env.WEBHOOK_SECRET

    if (!expectedSecret) {
      console.error('[Webhook] WEBHOOK_SECRET env var not set')
      return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 })
    }

    // Constant-time compare so response timing can't reveal how much of a
    // guessed secret is right.
    const given = Buffer.from(secret ?? '')
    const expected = Buffer.from(expectedSecret)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      console.warn('[Webhook] Invalid secret')
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    // ── 2. Parse body ────────────────────────────────────────────
    let payload: Record<string, unknown>
    try {
      payload = await request.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
    }

    const supabase = createAdminClient()

    // Audit context — every profile write in this handler is attributed to
    // the Systeme.io webhook. See profile_audit_log trigger.
    await supabase.rpc('set_audit_context', {
      p_user: null,
      p_source: 'webhook_systeme',
    })

    // ── 3. Extract email + tag (handles multiple Systeme.io formats) ──
    const email = (
      (payload.contact as Record<string, unknown>)?.email ??
      payload.email ??
      payload.contact_email ??
      ((payload.data as Record<string, unknown>)?.contact as Record<string, unknown>)?.email
    ) as string | undefined

    const tagName = (
      (payload.tag as Record<string, unknown>)?.name ??
      payload.tag_name ??
      payload.tag ??
      ((payload.data as Record<string, unknown>)?.tag as Record<string, unknown>)?.name ??
      (payload.data as Record<string, unknown>)?.tag
    ) as string | undefined

    const eventType = (
      payload.event_type ??
      payload.event ??
      'contact.tag_added'  // Default to tag_added if not specified
    ) as string

    // Extract first name from Systeme.io payload (multiple shapes possible).
    // Used only for the pre-signup welcome email personalization.
    function extractFirstName(): string | null {
      const fromData = ((payload.data as Record<string, unknown>)?.contact as Record<string, unknown>)?.fields as Record<string, unknown> | undefined
      const fromContact = (payload.contact as Record<string, unknown>)?.fields as Record<string, unknown> | undefined
      const first = (fromData?.first_name ?? fromContact?.first_name ?? payload.first_name) as string | undefined
      return first?.trim() || null
    }

    // Always log every incoming webhook
    await supabase.from('webhook_logs').insert({
      payload,
      tag_name:      tagName ?? null,
      contact_email: email ?? null,
      action:        'received',
    })

    if (!email || !tagName) {
      console.warn('[Webhook] Missing email or tag', { email, tagName, payload })
      return NextResponse.json({ error: 'Missing email or tag' }, { status: 400 })
    }

    // ── Helpers ──────────────────────────────────────────────────
    async function getProfile() {
      const { data } = await supabase
        .from('profiles')
        .select('id, enrolled_at, access_level, unlocked_modules, created_at, access_suspended, coach_id')
        .eq('email', email as string)
        .maybeSingle()
      return data
    }

    async function logAction(action: string) {
      await supabase.from('webhook_logs').insert({
        payload,
        tag_name:      tagName,
        contact_email: email,
        action,
      })
    }

    const topis = detectTopisTag(tagName)
    // Case-insensitive matching — Systeme.io has sent both 'contact.tag.added'
    // and uppercase variants in the past; this future-proofs us against either.
    const lowerEventType = (eventType ?? '').toLowerCase()
    const isAdded   = lowerEventType.includes('added')
    const isRemoved = lowerEventType.includes('removed')

    // ── TOPIS-Student (handles "TOPIS | Student", "TOPIS 77 Student", etc.) ──
    if (topis.isStudent && isAdded) {
      const profile = await getProfile()
      if (profile) {
        const updates: Record<string, unknown> = {
          program_type:     'topis',
          access_level:     'enrolled',
          enrolled_at:      profile.enrolled_at || new Date().toISOString(),
          access_suspended: false,
          updated_at:       new Date().toISOString(),
        }
        if (topis.batchNumber) updates.cohort_batch = topis.batchNumber
        await supabase.from('profiles').update(updates).eq('id', profile.id)
        await logAction('topis_enrolled')
        console.log(`[Webhook] TOPIS enrolled: ${email} (batch ${topis.batchNumber ?? 'n/a'})`)
      } else {
        await logAction('topis_enrolled_pending_signup')
        console.log(`[Webhook] TOPIS tag received but no account yet: ${email}`)
        // Fire pre-signup welcome — idempotent (skipped if already sent)
        await sendPreSignupWelcome({ email, firstName: extractFirstName() })
      }
      return NextResponse.json({ success: true, action: 'topis_enrolled' })
    }

    // ── Accel-Enrolled (handles "Accel-Enrolled", "Accelerator Program", etc.) ──
    if (isAccelTag(tagName) && isAdded) {
      const profile = await getProfile()

      // POLICY (July 1, 2026): new AP students no longer receive KLARO
      // access. Grandfather existing profiles created before the cutoff.
      // See lib/apKlaroPolicy.ts for the cutoff constant + revert path.
      if (profile) {
        if (isPostCutoffAPProfile(profile.created_at as string | null)) {
          await logAction('accelerator_enrolled_blocked_by_policy')
          console.log(`[Webhook] Accel-Enrolled blocked by July 1 policy — profile ${email} created ${profile.created_at}`)
          return NextResponse.json({ success: true, action: 'accelerator_enrolled_blocked_by_policy' })
        }

        // Grandfathered — pre-cutoff AP student keeps normal activation.
        const currentUnlocked: number[] = (profile as { unlocked_modules?: number[] }).unlocked_modules ?? []
        const mergedUnlocked = Array.from(new Set([...currentUnlocked, 1, 2])).sort((a, b) => a - b)

        const updates: Record<string, unknown> = {
          program_type:     'accelerator',
          coach_id:         DEFAULT_AP_COACH_ID,
          enrolled_at:      profile.enrolled_at || new Date().toISOString(),
          access_suspended: false,
          unlocked_modules: mergedUnlocked,
          updated_at:       new Date().toISOString(),
        }
        if (!profile.access_level || profile.access_level === 'pending') {
          updates.access_level = 'enrolled'
        }
        await supabase.from('profiles').update(updates).eq('id', profile.id)
        await logAction('accelerator_enrolled')
        console.log(`[Webhook] Accelerator enrolled: ${email} (unlocked modules 1, 2)`)
      } else {
        // No profile yet — under the July 1 policy, we no longer send the
        // "set up your KLARO account" pre-signup welcome to new AP contacts.
        if (isPostCutoffAPNow()) {
          await logAction('accelerator_enrolled_pending_signup_blocked_by_policy')
          console.log(`[Webhook] Accel-Enrolled pending signup blocked by July 1 policy: ${email}`)
        } else {
          await logAction('accelerator_enrolled_pending_signup')
          await sendPreSignupWelcome({ email, firstName: extractFirstName() })
        }
      }
      return NextResponse.json({ success: true, action: 'accelerator_enrolled' })
    }

    // ── TOPIS-[N]-UNSETTLED ──────────────────────────────────────
    if (topis.isUnsettled) {
      const profile = await getProfile()
      if (profile) {
        // Lock/unlock through set_payment_state so the audit row is labelled
        // 'webhook_systeme'; the payment-sync cron only lifts payment-labelled
        // locks (migrations/set_payment_state_rpc.sql).
        await supabase.rpc('set_payment_state', {
          p_student_id: profile.id,
          p_suspended: isAdded,
          p_source: 'webhook_systeme',
        })
        if (topis.batchNumber) {
          await supabase.from('profiles').update({ cohort_batch: topis.batchNumber }).eq('id', profile.id)
        }
        await logAction(isAdded ? 'access_suspended_unsettled' : 'access_restored_unsettled_removed')
      } else {
        await logAction(isAdded ? 'suspend_pending_signup' : 'restore_pending_signup')
      }
      return NextResponse.json({ success: true })
    }

    // ── TOPIS-[N]-2nd-Pay-Settled ────────────────────────────────
    if (topis.is2ndPay && isAdded) {
      const profile = await getProfile()
      if (profile) {
        const { nextDueDate } = await import('@/lib/paymentSchedule')
        const due2 = nextDueDate('topis', profile.enrolled_at, 2)
        await supabase
          .from('profiles')
          .update({
            access_suspended: false,
            cohort_batch:     topis.batchNumber ?? undefined,
            installments_paid: 2,
            next_payment_due_at: due2 ? due2.toISOString() : null,
            updated_at:       new Date().toISOString(),
          })
          .eq('id', profile.id)
        await logAction('access_restored_2nd_pay_settled')
      } else {
        await logAction('2nd_pay_settled_pending_signup')
      }
      return NextResponse.json({ success: true })
    }

    // ── TOPIS-[N]-Full-Payment ───────────────────────────────────
    if (topis.isFullPay && isAdded) {
      const profile = await getProfile()
      if (profile) {
        await supabase
          .from('profiles')
          .update({
            access_level:           'full_access',
            access_suspended:       false,
            cohort_batch:           topis.batchNumber ?? undefined,
            full_access_granted_at: new Date().toISOString(),
            installments_paid:      3,
            next_payment_due_at:    null,
            updated_at:             new Date().toISOString(),
          })
          .eq('id', profile.id)
        await logAction('access_restored_full_payment')
      } else {
        await logAction('full_payment_pending_signup')
      }
      return NextResponse.json({ success: true })
    }

    // ── Overdue / Unsettled (AP + TOPIS, all naming generations) ──
    // Tag added → suspend (payment hold screen + API 403).
    // Tag removed → restore.
    if (isDelinquencyTag(tagName)) {
      const profile = await getProfile()
      if (profile) {
        await supabase.rpc('set_payment_state', {
          p_student_id: profile.id,
          p_suspended: isAdded,
          p_source: 'webhook_systeme',
        })
        await logAction(isAdded ? 'access_suspended_overdue' : 'access_restored_overdue_removed')
      } else {
        await logAction(isAdded ? 'suspend_overdue_pending_signup' : 'restore_overdue_pending_signup')
      }
      return NextResponse.json({ success: true })
    }

    // ── AP payment tags ──────────────────────────────────────────
    const apPay = detectApPaymentTag(tagName)

    // Accel-Full-Payment / AP | PAYMENT | FULLY_PAID → full access.
    // (Previously unhandled — fully-paid AP students stayed on 'enrolled'.)
    if (apPay.isFullPaid && isAdded) {
      const profile = await getProfile()
      if (profile) {
        await supabase
          .from('profiles')
          .update({
            access_level:           'full_access',
            program_type:           'accelerator',
            coach_id:               profile.coach_id ?? DEFAULT_AP_COACH_ID,
            access_suspended:       false,
            enrolled_at:            profile.enrolled_at || new Date().toISOString(),
            full_access_granted_at: new Date().toISOString(),
            installments_paid:      2,
            next_payment_due_at:    null,
            updated_at:             new Date().toISOString(),
          })
          .eq('id', profile.id)
        await logAction('accelerator_full_access_granted')
      } else {
        // No KLARO profile. July 1 policy: new AP students don't get KLARO,
        // so just log — the orphan-claim path deliberately won't pick this up
        // for post-cutoff signups.
        await logAction('accelerator_full_payment_pending_signup')
      }
      return NextResponse.json({ success: true })
    }

    // AP | PAYMENT | PAY_n → an installment was settled; lift any hold and
    // advance the schedule (AP plan: 2 payments, next due = enrolled + 30d×n).
    if (apPay.installmentNum !== null && isAdded) {
      const profile = await getProfile()
      if (profile) {
        const { nextDueDate } = await import('@/lib/paymentSchedule')
        const paid = apPay.installmentNum
        const due = nextDueDate('accelerator', profile.enrolled_at, paid)
        await supabase
          .from('profiles')
          .update({
            access_suspended: false,
            installments_paid: paid,
            next_payment_due_at: due ? due.toISOString() : null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', profile.id)
        await logAction(`installment_paid_ap_${paid}`)
      } else {
        await logAction('installment_paid_pending_signup')
      }
      return NextResponse.json({ success: true })
    }

    // TOPIS | [N] | PAYMENT | PAY_n → installment settled (TOPIS plan: 3).
    const topisInstallment = detectTopisInstallment(tagName)
    if (topisInstallment !== null && isAdded) {
      const profile = await getProfile()
      if (profile) {
        const { nextDueDate } = await import('@/lib/paymentSchedule')
        const due = nextDueDate('topis', profile.enrolled_at, topisInstallment)
        await supabase
          .from('profiles')
          .update({
            access_suspended: false,
            installments_paid: topisInstallment,
            next_payment_due_at: due ? due.toISOString() : null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', profile.id)
        await logAction(`installment_paid_topis_${topisInstallment}`)
      } else {
        await logAction('installment_paid_pending_signup')
      }
      return NextResponse.json({ success: true })
    }

    // ── Klaro Tier Tags ──────────────────────────────────────────
    const TIER_MAP: Record<string, string> = {
      'klaro-tier1': 'tier1',
      'klaro-tier2': 'tier2',
      'klaro-tier3': 'tier3',
    }
    const tierLevel = TIER_MAP[tagName.toLowerCase()]
    if (tierLevel && isAdded) {
      const profile = await getProfile()
      if (profile) {
        await supabase
          .from('profiles')
          .update({
            access_level:     tierLevel,
            enrolled_at:      profile.enrolled_at || new Date().toISOString(),
            access_suspended: false,
            updated_at:       new Date().toISOString(),
          })
          .eq('id', profile.id)
        await logAction(`tier_access_granted_${tierLevel}`)
      } else {
        await logAction(`tier_access_pending_signup_${tierLevel}`)
        // Fire pre-signup welcome — idempotent (skipped if already sent)
        await sendPreSignupWelcome({ email, firstName: extractFirstName() })
      }
      return NextResponse.json({ success: true })
    }

    // ── Legacy: KLARO-FULLPAY ────────────────────────────────────
    const ACCESS_TAG   = process.env.SYSTEME_ACCESS_TAG   || 'KLARO-FULLPAY'
    const ENROLLED_TAG = process.env.SYSTEME_ENROLLED_TAG || 'KLARO-ENROLLED'

    if (tagName === ACCESS_TAG) {
      if (isAdded) {
        const profile = await getProfile()
        if (profile) {
          await supabase
            .from('profiles')
            .update({
              access_level:           'full_access',
              full_access_granted_at: new Date().toISOString(),
              enrolled_at:            profile.enrolled_at || new Date().toISOString(),
              access_suspended:       false,
              updated_at:             new Date().toISOString(),
            })
            .eq('id', profile.id)
          await logAction('access_granted')
        } else {
          await logAction('access_granted_pending_signup')
          // Fire pre-signup welcome — idempotent (skipped if already sent)
          await sendPreSignupWelcome({ email, firstName: extractFirstName() })
        }
      }
      if (isRemoved) {
        await supabase
          .from('profiles')
          .update({ access_level: 'pending', updated_at: new Date().toISOString() })
          .eq('email', email)
        await logAction('access_revoked')
      }
      return NextResponse.json({ success: true })
    }

    // ── Legacy: KLARO-ENROLLED ───────────────────────────────────
    if (tagName === ENROLLED_TAG && isAdded) {
      const profile = await getProfile()
      if (profile) {
        await supabase
          .from('profiles')
          .update({
            access_level: 'enrolled',
            enrolled_at:  new Date().toISOString(),
            updated_at:   new Date().toISOString(),
          })
          .eq('id', profile.id)
        await logAction('enrolled')
      }
      return NextResponse.json({ success: true })
    }

    // ── Unrecognized tag — log and ignore ─────────────────────────
    console.log('[Webhook] Ignoring unrecognized tag:', tagName)
    await logAction('ignored_unknown_tag')
    return NextResponse.json({ success: true, ignored: true, tag: tagName })

  } catch (error) {
    console.error('[Webhook] Error:', error)
    return NextResponse.json({ error: 'Webhook processing failed' }, { status: 500 })
  }
}

// Systeme.io may send a GET to verify the endpoint
export async function GET() {
  return NextResponse.json({ status: 'KLARO webhook endpoint active' }, { status: 200 })
}
