// Email-OTP second-factor policy: who needs it, and how "this device/
// session already proved it" gets remembered.
//
// Two different persistence lifetimes are deliberately in play here:
//  - sessionStorage (otp_verified_<id>) — "this browser tab/app session has
//    already completed OTP". Survives a page refresh (so nobody's
//    re-prompted every reload mid-session) but clears when the tab/app is
//    actually closed and relaunched — a fresh launch means a fresh
//    sessionStorage, so the next isOtpRequiredForProfile check falls
//    through to the localStorage device-trust check below regardless of
//    Supabase's own persisted (localStorage) session still being valid
//    underneath.
//  - localStorage (trusted_<id>) — "this device completed OTP, as of this
//    timestamp". Every role's trust EXPIRES after TRUST_DURATION_MS (two
//    weeks) — re-verifying (e.g. the next time it's actually asked for)
//    just resets the clock, rather than this being a one-time "forever"
//    exemption. Two weeks balances not re-prompting someone constantly on
//    their own device against a stolen/shared device eventually losing
//    that trust on its own.
const TRUST_DURATION_MS = 14 * 24 * 60 * 60 * 1000

export function isOtpRequiredForProfile(profile) {
  if (!profile) return false
  if (profile.role === 'admin' || profile.role === 'pm' || profile.role === 'superintendent' || profile.role === 'foreman') {
    try {
      const trustedAt = parseInt(localStorage.getItem(`trusted_${profile.id}`), 10)
      return !trustedAt || (Date.now() - trustedAt) > TRUST_DURATION_MS
    } catch { return true }
  }
  // Unrecognized/missing role (e.g. a synthesized fallback profile from a
  // profile-fetch failure) — don't lock someone out over a role we don't
  // otherwise enforce OTP for.
  return false
}

export function markDeviceTrusted(profile) {
  if (!profile) return
  if (profile.role === 'admin' || profile.role === 'pm' || profile.role === 'superintendent' || profile.role === 'foreman') {
    try { localStorage.setItem(`trusted_${profile.id}`, Date.now().toString()) } catch {}
  }
}

export function readOtpVerified(userId) {
  if (!userId) return true
  try { return sessionStorage.getItem(`otp_verified_${userId}`) === 'true' } catch { return false }
}

export function writeOtpVerified(userId) {
  if (!userId) return
  try { sessionStorage.setItem(`otp_verified_${userId}`, 'true') } catch {}
}

export function clearOtpVerified(userId) {
  if (!userId) return
  try { sessionStorage.removeItem(`otp_verified_${userId}`) } catch {}
}
