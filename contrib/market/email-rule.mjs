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
