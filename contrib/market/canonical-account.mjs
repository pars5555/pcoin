// Canonical account uniqueness and per-account cap aggregation for market.pc.am.
//
// Works cleanly both with canonical-email.sql applied (fast indexed columns +
// atomic DB-level UNIQUE enforcement on users.canonical_email_unique) and
// against unmigrated throwaway test databases (in-process canonical filtering).
//
// Probing runs on `pool`, never on a caller's transaction `conn`, so a missing
// column probe can never interfere with an open transaction.

import { canonicalEmail, sameAccount } from './email-rule.mjs';

export function makeCanonicalAccount({ pool, log = console, now = Date.now }) {
  const q = async (sql, args = [], conn = pool) => (await conn.query(sql, args))[0];
  let usersReady = false;
  let ordersReady = false;
  let sellsReady = false;
  let lastProbe = 0;

  async function probeTable(sql) {
    try {
      await q(sql);
      return true;
    } catch {
      return false;
    }
  }

  async function init() {
    lastProbe = now();
    const [u, o, s] = await Promise.all([
      probeTable('SELECT canonical_email, canonical_email_unique FROM users LIMIT 0'),
      probeTable('SELECT canonical_email FROM orders LIMIT 0'),
      probeTable('SELECT canonical_email FROM sells LIMIT 0'),
    ]);
    usersReady = u;
    ordersReady = o;
    sellsReady = s;
    if (!u || !o || !s) {
      const missing = [u ? null : 'users', o ? null : 'orders', s ? null : 'sells'].filter(Boolean);
      log.warn?.(`[canonical-email] fallback active for: ${missing.join(', ')}. Apply canonical-email.sql.`);
    }
    return { users: usersReady, orders: ordersReady, sells: sellsReady };
  }

  async function ensure() {
    if (usersReady && ordersReady && sellsReady) return { users: true, orders: true, sells: true };
    const t = now();
    if (lastProbe && t - lastProbe < 30_000) return { users: usersReady, orders: ordersReady, sells: sellsReady };
    return init();
  }

  const schemaStatus = () => ({ users: usersReady, orders: ordersReady, sells: sellsReady });
  const canonOf = (email) => canonicalEmail(email) || String(email || '').trim().toLowerCase();

  /** Register a new account, blocking Gmail dot-trick / +tag / googlemail.com
   *  duplicates both via pre-check and atomically via UNIQUE(canonical_email_unique). */
  async function registerUser({ email, salt, hash, ip, verifyRequired }) {
    const em = String(email || '').trim().toLowerCase();
    const canon = canonicalEmail(em);
    if (!canon) return { status: 400, error: 'invalid email' };
    await ensure();

    try {
      if (usersReady) {
        // Belt-and-suspenders check before INSERT: catches the edge case where
        // only legacy secondary alias rows (canonical_email_unique IS NULL) exist.
        const existing = await q('SELECT email FROM users WHERE canonical_email = ? LIMIT 1', [canon]);
        if (existing.length) return { status: 409, error: 'account already exists' };

        if (verifyRequired) {
          await q(
            `INSERT INTO users
               (email, canonical_email, canonical_email_unique, salt, hash, signup_ip, last_ip, last_login, verify_required)
             VALUES (?,?,?,?,?,?,?,NOW(),1)`,
            [em, canon, canon, salt, hash, ip, ip]);
        } else {
          await q(
            `INSERT INTO users
               (email, canonical_email, canonical_email_unique, salt, hash, signup_ip, last_ip, last_login)
             VALUES (?,?,?,?,?,?,?,NOW())`,
            [em, canon, canon, salt, hash, ip, ip]);
        }
      } else {
        if (canon.endsWith('@gmail.com')) {
          const rows = await q(
            `SELECT email FROM users WHERE LOWER(email) LIKE '%@gmail.com' OR LOWER(email) LIKE '%@googlemail.com'`);
          if (rows.some((r) => canonicalEmail(r.email) === canon)) {
            return { status: 409, error: 'account already exists' };
          }
        } else {
          const rows = await q('SELECT email FROM users WHERE email = ?', [em]);
          if (sameAccount(rows, em)) return { status: 409, error: 'account already exists' };
        }
        if (verifyRequired) {
          await q(
            `INSERT INTO users (email, salt, hash, signup_ip, last_ip, last_login, verify_required)
             VALUES (?,?,?,?,?,NOW(),1)`,
            [em, salt, hash, ip, ip]);
        } else {
          await q(
            `INSERT INTO users (email, salt, hash, signup_ip, last_ip, last_login)
             VALUES (?,?,?,?,?,NOW())`,
            [em, salt, hash, ip, ip]);
        }
      }
    } catch (e) {
      if (e && e.code === 'ER_DUP_ENTRY') return { status: 409, error: 'account already exists' };
      throw e;
    }
    return { status: 200, email: em, canonicalEmail: canon };
  }

  /** Cumulative PCN bought/reserved by this canonical inbox over the rolling
   *  `days` window. `lock = true` takes FOR UPDATE inside a transaction. */
  async function accountBoughtPcn(email, days, conn = pool, lock = false) {
    await ensure();
    const canon = canonOf(email);
    if (ordersReady) {
      const r = await q(
        `SELECT COALESCE(SUM(quoted_pcn),0) AS t FROM orders
          WHERE canonical_email = ?
            AND created_at >= (NOW() - INTERVAL ? DAY)
            AND status IN ('pending','awaiting_delivery','sending','delivered','needs_review')` +
        (lock ? ' FOR UPDATE' : ''),
        [canon, days], conn);
      return Number(r[0].t);
    }
    const rows = await q(
      `SELECT email, quoted_pcn FROM orders
        WHERE created_at >= (NOW() - INTERVAL ? DAY)
          AND status IN ('pending','awaiting_delivery','sending','delivered','needs_review')` +
      (lock ? ' FOR UPDATE' : ''),
      [days], conn);
    let total = 0;
    for (const r of rows) {
      if (canonOf(r.email) === canon) total += Number(r.quoted_pcn || 0);
    }
    return total;
  }

  /** Unpaid pending orders held by this canonical inbox. */
  async function pendingOrdersFor(email, conn = pool) {
    await ensure();
    const canon = canonOf(email);
    if (ordersReady) {
      return q(
        `SELECT order_id AS orderId, usd, quoted_pcn AS quotedPcn, invoice_url AS invoiceUrl,
                created_at AS createdAt
           FROM orders WHERE canonical_email = ? AND status = 'pending'
          ORDER BY created_at DESC`,
        [canon], conn);
    }
    const rows = await q(
      `SELECT email, order_id AS orderId, usd, quoted_pcn AS quotedPcn, invoice_url AS invoiceUrl,
              created_at AS createdAt
         FROM orders WHERE status = 'pending'
        ORDER BY created_at DESC`,
      [], conn);
    return rows
      .filter((r) => canonOf(r.email) === canon)
      .map(({ email: _e, ...rest }) => rest);
  }

  /** Orders created in the last hour by this canonical inbox (including cancelled/expired). */
  async function recentOrdersLastHour(email, conn = pool) {
    await ensure();
    const canon = canonOf(email);
    if (ordersReady) {
      const [{ recent }] = await q(
        `SELECT COUNT(*) AS recent FROM orders
          WHERE canonical_email = ? AND created_at > (NOW() - INTERVAL 1 HOUR)`,
        [canon], conn);
      return Number(recent);
    }
    const rows = await q(
      `SELECT email FROM orders WHERE created_at > (NOW() - INTERVAL 1 HOUR)`,
      [], conn);
    return rows.filter((r) => canonOf(r.email) === canon).length;
  }

  /** Record a new pending buy order with its canonical_email stamped. */
  async function insertOrder(conn, { orderId, email, usd, address, quotedPcn, quotedPrice, ip, userAgent }) {
    await ensure();
    const canon = canonOf(email);
    if (ordersReady) {
      await conn.query(
        `INSERT INTO orders (order_id, email, canonical_email, usd, address, quoted_pcn, quoted_price, status,
                             ip, user_agent)
         VALUES (?,?,?,?,?,?,?, 'pending', ?, ?)`,
        [orderId, email, canon, usd, address, quotedPcn, quotedPrice, ip, userAgent]);
    } else {
      await conn.query(
        `INSERT INTO orders (order_id, email, usd, address, quoted_pcn, quoted_price, status,
                             ip, user_agent)
         VALUES (?,?,?,?,?,?, 'pending', ?, ?)`,
        [orderId, email, usd, address, quotedPcn, quotedPrice, ip, userAgent]);
    }
  }

  /** Cumulative USD sold today (UTC) by this canonical inbox. */
  async function soldTodayUsd(email, conn = pool, lock = false) {
    await ensure();
    const canon = canonOf(email);
    if (sellsReady) {
      const r = await q(
        `SELECT COALESCE(SUM(usd),0) AS t FROM sells
          WHERE canonical_email = ? AND created_at >= UTC_DATE()` + (lock ? ' FOR UPDATE' : ''),
        [canon], conn);
      return Number(r[0].t);
    }
    const rows = await q(
      `SELECT email, usd FROM sells WHERE created_at >= UTC_DATE()` + (lock ? ' FOR UPDATE' : ''),
      [], conn);
    let total = 0;
    for (const r of rows) {
      if (canonOf(r.email) === canon) total += Number(r.usd || 0);
    }
    return total;
  }

  /** Record a new sell request with its canonical_email stamped. */
  async function insertSell(conn, { sellId, email, pcn, usd }) {
    await ensure();
    const canon = canonOf(email);
    if (sellsReady) {
      await conn.query(
        `INSERT INTO sells (sell_id, email, canonical_email, pcn, usd) VALUES (?,?,?,?,?)`,
        [sellId, email, canon, pcn, usd]);
    } else {
      await conn.query(
        `INSERT INTO sells (sell_id, email, pcn, usd) VALUES (?,?,?,?)`,
        [sellId, email, pcn, usd]);
    }
  }

  return {
    init,
    ensure,
    schemaStatus,
    registerUser,
    accountBoughtPcn,
    pendingOrdersFor,
    recentOrdersLastHour,
    insertOrder,
    soldTodayUsd,
    insertSell,
  };
}
