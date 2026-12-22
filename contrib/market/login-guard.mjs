// WRONG PASSWORDS ARE COUNTED. This one form signs people in to market, exchange
// and the wrap desk, and until 2026-12-22 the only brake on guessing was the
// anti-bot check -- which costs an attacker a fraction of a cent per try -- and
// nobody was told when it happened.
//
// Three limits, chosen so that a stranger cannot lock a customer out cheaply:
//   * one connection against one account:  6 wrong in 15 minutes
//   * one connection against everybody:   30 wrong in 15 minutes
//   * one account, from anywhere:         50 wrong in an hour. "Forgot password"
//     still works then, and signs the owner straight in.
// The answer is the same for an address with no account, so none of this tells
// anybody who has one. In memory: a restart only gives the tries back.
const MIN = 60_000;
const LIMITS = { pair: [6, 15 * MIN], ip: [30, 15 * MIN], account: [50, 60 * MIN] };
const ALERT_EVERY = 6 * 60 * MIN;

// An IPv6 customer gets a whole /64, so its addresses count as one connection.
const net = (ip) => (String(ip || '?').includes(':') ? String(ip).split(':').slice(0, 4).join(':') : String(ip || '?'));
/** For the ops channel: enough to recognise an account, not enough to leak it. */
export const shortEmail = (e) => String(e || '').replace(/^(.{1,2}).*(@.*)$/, '$1…$2');
const html = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function makeLoginGuard({ notify = () => {}, now = Date.now } = {}) {
  const wrong = new Map();      // key -> times
  const told = new Map();       // key -> time of the last alert
  const recent = (key, windowMs) => {
    const t = now();
    const keep = (wrong.get(key) || []).filter((x) => t - x < windowMs);
    if (keep.length) wrong.set(key, keep); else wrong.delete(key);
    return keep.length;
  };
  const keys = (email, ip) => ({ pair: `p|${email}|${net(ip)}`, ip: `i|${net(ip)}`, account: `a|${email}` });
  const alertOnce = (key, text) => {
    const t = now();
    if (t - (told.get(key) ?? -Infinity) < ALERT_EVERY) return;
    told.set(key, t);
    if (told.size > 5_000) told.clear();
    try { Promise.resolve(notify(text)).catch(() => {}); } catch { /* an alert must not stop a sign-in */ }
  };

  return {
    /** null = go on; otherwise the reason to refuse with 429. */
    blocked(email, ip) {
      const k = keys(email, ip);
      if (recent(k.account, LIMITS.account[1]) >= LIMITS.account[0]) {
        return 'Too many wrong passwords for this account. Press "Forgot password" to get in now, or try again in an hour.';
      }
      if (recent(k.pair, LIMITS.pair[1]) >= LIMITS.pair[0] || recent(k.ip, LIMITS.ip[1]) >= LIMITS.ip[0]) {
        return 'Too many wrong passwords. Wait 15 minutes, or press "Forgot password".';
      }
      return null;
    },
    failed(email, ip) {
      const k = keys(email, ip), t = now();
      if (wrong.size > 50_000) wrong.clear();       // bounded; a flood only resets the counts
      for (const key of Object.values(k)) wrong.set(key, [...(wrong.get(key) || []), t].slice(-60));
      if (recent(k.account, LIMITS.account[1]) >= LIMITS.account[0]) {
        alertOnce(k.account, `\u{1F534} <b>Somebody is guessing a customer's password</b>\n`
          + `${LIMITS.account[0]} wrong passwords in an hour for <code>${html(shortEmail(email))}</code>, the last from <code>${html(ip)}</code>. `
          + 'Sign-in to that account is paused for an hour; "Forgot password" still works.\n'
          + 'What to do: nothing, unless the customer writes to you.');
      } else if (recent(k.ip, LIMITS.ip[1]) >= LIMITS.ip[0]) {
        alertOnce(k.ip, `\u{1F7E1} <b>One connection is trying many passwords</b>\n`
          + `${LIMITS.ip[0]} wrong passwords in 15 minutes from <code>${html(ip)}</code>. It is refused for 15 minutes at a time.\n`
          + 'What to do: nothing. If it goes on for hours, block the address in Cloudflare.');
      }
    },
    /** The right password from here: forget this connection's mistakes on this account. */
    passed(email, ip) { wrong.delete(keys(email, ip).pair); },
  };
}
