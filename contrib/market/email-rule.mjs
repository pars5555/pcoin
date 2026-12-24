// What counts as an email address here. One definition, used by the server and
// by the tests, so a test can never pass against an older copy of the rule.
//
// PLAIN ASCII ONLY, and this is a security rule rather than a formatting one.
// The customer tables use the collation utf8mb4_unicode_ci, which treats
// letters that only LOOK alike as equal: "victim@gmàil.com" finds the account
// "victim@gmail.com". Until 2026-12-22 a password reset asked for with such an
// address matched the victim's account and mailed the link to the address as
// typed -- a domain anybody can register. Invisible control characters are
// ignored by the same comparison, so they are refused too.
//
// '|' is the session-token delimiter and must never appear in an identity.
export const VALID_EMAIL = /^(?=[\x21-\x7e]+$)[^@|]+@[^@|]+\.[^@|]+$/;

// Canonical inbox identity for registration uniqueness and per-account caps.
//
// Gmail (both @gmail.com and @googlemail.com) ignores dots and anything from
// '+' onward in the local part, delivering `a.b+tag@googlemail.com` to the
// same inbox as `ab@gmail.com`. Treating raw strings as separate accounts lets
// one Gmail inbox open unlimited accounts to bypass per-account buy/sell caps
// here or self-refer on exchange.pc.am.
//
// Non-Gmail domains keep their local part (including dots) intact because mail
// servers outside Gmail do not universally fold them.
//
// Returns the canonical lowercase ASCII address, or null if the address is not
// valid (including degenerate Gmail locals like `...@gmail.com` or
// `+tag@gmail.com`, or trailing-dot domains like `a@gmail.com.`).
export function canonicalEmail(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!VALID_EMAIL.test(s)) return null;
  const at = s.indexOf('@');
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  if (domain.endsWith('.')) return null;
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const plus = local.indexOf('+');
    const base = (plus >= 0 ? local.slice(0, plus) : local).replace(/\./g, '');
    if (!base) return null;
    return `${base}@gmail.com`;
  }
  return s;
}

export function sameCanonicalEmail(a, b) {
  const ca = canonicalEmail(a);
  return ca !== null && ca === canonicalEmail(b);
}

// The database's answer is only a candidate: "a row came back" does not mean
// "this address has the account". Returns the stored address when it is the
// same address, otherwise null.
export function sameAccount(rows, email) {
  const want = String(email || '').toLowerCase();
  for (const r of rows || []) {
    if (r && String(r.email).toLowerCase() === want) return String(r.email);
  }
  return null;
}
