// Tests for email-rule.mjs canonicalization and canonical-account.mjs.
// Run: node canonical-email-test.mjs

import { VALID_EMAIL, canonicalEmail, sameCanonicalEmail, sameAccount } from './email-rule.mjs';
import { makeCanonicalAccount } from './canonical-account.mjs';

let pass = 0, fail = 0;
const ok = (name, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  good ? pass++ : fail++;
  console.log(`  ${good ? 'ok  ' : 'FAIL'} ${name}${good ? '' : `\n         got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`);
};

// Fake MariaDB pool implementing both migrated (canonical_email + UNIQUE
// canonical_email_unique) and unmigrated schemas.
function fakeDb({ migrated = true } = {}) {
  const db = {
    migrated,
    users: new Map(), // email -> { email, canonical_email, canonical_email_unique, verify_required }
    orders: [],       // { order_id, email, canonical_email, usd, quoted_pcn, status, created_ms }
    sells: [],        // { sell_id, email, canonical_email, pcn, usd, created_ms }
    nowMs: 1_798_000_000_000,
  };
  const dupErr = () => { const e = new Error('Duplicate entry'); e.code = 'ER_DUP_ENTRY'; return e; };

  const query = async (sql, a = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/LIMIT 0$/.test(s)) {
      if (!db.migrated) throw new Error("Unknown column 'canonical_email'");
      return [[]];
    }
    if (/^SELECT email FROM users WHERE canonical_email = \? LIMIT 1$/.test(s)) {
      const hit = [...db.users.values()].find((u) => u.canonical_email === a[0]);
      return [hit ? [{ email: hit.email }] : []];
    }
    if (/^SELECT email FROM users WHERE LOWER\(email\) LIKE/.test(s)) {
      const rows = [...db.users.values()]
        .filter((u) => /@(gmail|googlemail)\.com$/i.test(u.email))
        .map((u) => ({ email: u.email }));
      return [rows];
    }
    if (/^SELECT email FROM users WHERE email = \?$/.test(s)) {
      const hit = db.users.get(String(a[0]).toLowerCase());
      return [hit ? [{ email: hit.email }] : []];
    }
    if (/^INSERT INTO users \(email, canonical_email, canonical_email_unique,/.test(s)) {
      const [em, canon, canonUniq] = a;
      if (db.users.has(em)) throw dupErr();
      if (canonUniq !== null && canonUniq !== undefined) {
        if ([...db.users.values()].some((u) => u.canonical_email_unique === canonUniq)) throw dupErr();
      }
      db.users.set(em, { email: em, canonical_email: canon, canonical_email_unique: canonUniq });
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO users \(email, salt,/.test(s)) {
      const [em] = a;
      if (db.users.has(em)) throw dupErr();
      db.users.set(em, { email: em, canonical_email: null, canonical_email_unique: null });
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO orders \(order_id, email, canonical_email,/.test(s)) {
      db.orders.push({
        order_id: a[0], email: a[1], canonical_email: a[2], usd: Number(a[3]),
        quoted_pcn: Number(a[5]), status: 'pending', created_ms: db.nowMs,
      });
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO orders \(order_id, email, usd,/.test(s)) {
      db.orders.push({
        order_id: a[0], email: a[1], canonical_email: null, usd: Number(a[2]),
        quoted_pcn: Number(a[4]), status: 'pending', created_ms: db.nowMs,
      });
      return [{ affectedRows: 1 }];
    }
    if (/^SELECT COALESCE\(SUM\(quoted_pcn\),0\) AS t FROM orders WHERE canonical_email = \?/.test(s)) {
      const [canon, days] = a;
      const cutoff = db.nowMs - days * 86_400_000;
      const live = new Set(['pending', 'awaiting_delivery', 'sending', 'delivered', 'needs_review']);
      const t = db.orders
        .filter((o) => o.canonical_email === canon && o.created_ms >= cutoff && live.has(o.status))
        .reduce((acc, o) => acc + o.quoted_pcn, 0);
      return [[{ t }]];
    }
    if (/^SELECT email, quoted_pcn FROM orders WHERE created_at >=/.test(s)) {
      const [days] = a;
      const cutoff = db.nowMs - days * 86_400_000;
      const live = new Set(['pending', 'awaiting_delivery', 'sending', 'delivered', 'needs_review']);
      return [db.orders
        .filter((o) => o.created_ms >= cutoff && live.has(o.status))
        .map((o) => ({ email: o.email, quoted_pcn: o.quoted_pcn }))];
    }
    if (/^SELECT order_id AS orderId, .* FROM orders WHERE canonical_email = \? AND status = 'pending'/.test(s)) {
      return [db.orders
        .filter((o) => o.canonical_email === a[0] && o.status === 'pending')
        .map((o) => ({ orderId: o.order_id, usd: o.usd, quotedPcn: o.quoted_pcn, invoiceUrl: null, createdAt: o.created_ms }))];
    }
    if (/^SELECT email, order_id AS orderId, .* FROM orders WHERE status = 'pending'/.test(s)) {
      return [db.orders
        .filter((o) => o.status === 'pending')
        .map((o) => ({ email: o.email, orderId: o.order_id, usd: o.usd, quotedPcn: o.quoted_pcn, invoiceUrl: null, createdAt: o.created_ms }))];
    }
    if (/^SELECT COUNT\(\*\) AS recent FROM orders WHERE canonical_email = \?/.test(s)) {
      const cutoff = db.nowMs - 3_600_000;
      const recent = db.orders.filter((o) => o.canonical_email === a[0] && o.created_ms > cutoff).length;
      return [[{ recent }]];
    }
    if (/^SELECT email FROM orders WHERE created_at >/.test(s)) {
      const cutoff = db.nowMs - 3_600_000;
      return [db.orders.filter((o) => o.created_ms > cutoff).map((o) => ({ email: o.email }))];
    }
    if (/^INSERT INTO sells \(sell_id, email, canonical_email,/.test(s)) {
      db.sells.push({ sell_id: a[0], email: a[1], canonical_email: a[2], pcn: Number(a[3]), usd: Number(a[4]), created_ms: db.nowMs });
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO sells \(sell_id, email, pcn,/.test(s)) {
      db.sells.push({ sell_id: a[0], email: a[1], canonical_email: null, pcn: Number(a[2]), usd: Number(a[3]), created_ms: db.nowMs });
      return [{ affectedRows: 1 }];
    }
    if (/^SELECT COALESCE\(SUM\(usd\),0\) AS t FROM sells WHERE canonical_email = \?/.test(s)) {
      const t = db.sells.filter((x) => x.canonical_email === a[0]).reduce((acc, x) => acc + x.usd, 0);
      return [[{ t }]];
    }
    if (/^SELECT email, usd FROM sells WHERE created_at >=/.test(s)) {
      return [db.sells.map((x) => ({ email: x.email, usd: x.usd }))];
    }
    throw new Error('fakeDb: unexpected query: ' + s);
  };

  db.pool = { query };
  return db;
}

console.log('\ncanonicalEmail() normalization rules');
{
  ok('plain gmail stays lowercase', canonicalEmail('Alice@Gmail.COM'), 'alice@gmail.com');
  ok('dot-trick stripped on gmail.com', canonicalEmail('a.l.i.c.e@gmail.com'), 'alice@gmail.com');
  ok('+tag stripped on gmail.com', canonicalEmail('alice+ref1@gmail.com'), 'alice@gmail.com');
  ok('multiple +tags stripped on gmail.com', canonicalEmail('alice+a+b@gmail.com'), 'alice@gmail.com');
  ok('googlemail.com unified to gmail.com', canonicalEmail('alice@googlemail.com'), 'alice@gmail.com');
  ok('combined dot + tag + uppercase + googlemail.com', canonicalEmail('  A.L.I.C.E+farm.99@GoogleMail.COM  '), 'alice@gmail.com');
  ok('sameCanonicalEmail matches all Gmail alias variants',
    [
      sameCanonicalEmail('abc@gmail.com', 'a.b.c@gmail.com'),
      sameCanonicalEmail('abc@gmail.com', 'abc+1@gmail.com'),
      sameCanonicalEmail('abc@gmail.com', 'a.b.c+tag@googlemail.com'),
      sameCanonicalEmail('a.b@gmail.com', 'a.b+other@gmail.com'),
    ],
    [true, true, true, true]);
  ok('non-Gmail domains keep dots intact',
    [
      canonicalEmail('a.b@example.com'),
      canonicalEmail('ab@example.com'),
      sameCanonicalEmail('a.b@example.com', 'ab@example.com'),
      canonicalEmail('first.last@pc.am'),
      sameCanonicalEmail('first.last@pc.am', 'firstlast@pc.am'),
    ],
    ['a.b@example.com', 'ab@example.com', false, 'first.last@pc.am', false]);
  ok('non-Gmail domains keep +tag intact and do not fold lookalike domains',
    [
      canonicalEmail('a.b+1@example.com'),
      canonicalEmail('a.b@notgmail.com'),
      canonicalEmail('a.b@sub.gmail.com'),
    ],
    ['a.b+1@example.com', 'a.b@notgmail.com', 'a.b@sub.gmail.com']);
  ok('degenerate Gmail locals are rejected',
    [
      canonicalEmail('...@gmail.com'),
      canonicalEmail('+tag@gmail.com'),
      canonicalEmail('..+tag@googlemail.com'),
      canonicalEmail('a@gmail.com.'),
    ],
    [null, null, null, null]);
  ok('non-ASCII lookalikes, pipe, and whitespace are rejected',
    [
      canonicalEmail('alice@gm\u00e0il.com'),
      canonicalEmail('a|b@gmail.com'),
      canonicalEmail('a b@gmail.com'),
      canonicalEmail('alice@gmail.com\x01'),
    ],
    [null, null, null, null]);
  ok('VALID_EMAIL and sameAccount remain exact',
    [VALID_EMAIL.test('a.b+c@example.com'), sameAccount([{ email: 'a.b@gmail.com' }], 'ab@gmail.com')],
    [true, null]);
}

console.log('\nregistration uniqueness (migrated + fallback + legacy cluster preservation)');
for (const migrated of [true, false]) {
  const mode = migrated ? 'migrated' : 'fallback';
  const db = fakeDb({ migrated });
  const CA = makeCanonicalAccount({ pool: db.pool, log: { warn() {} } });
  await CA.init();

  const reg = (email) => CA.registerUser({ email, salt: 's'.repeat(32), hash: 'h'.repeat(128), ip: '1.2.3.4', verifyRequired: true });

  ok(`[${mode}] first Gmail registration succeeds`, (await reg('john.doe@gmail.com')).status, 200);
  ok(`[${mode}] dotless Gmail duplicate refused (409)`, (await reg('johndoe@gmail.com')).status, 409);
  ok(`[${mode}] re-dotted Gmail duplicate refused (409)`, (await reg('j.o.h.n.d.o.e@gmail.com')).status, 409);
  ok(`[${mode}] +tag Gmail duplicate refused (409)`, (await reg('john.doe+farm1@gmail.com')).status, 409);
  ok(`[${mode}] googlemail.com duplicate refused (409)`, (await reg('johndoe@googlemail.com')).status, 409);
  ok(`[${mode}] combined dot + tag + googlemail.com refused (409)`, (await reg('J.O.H.N.D.O.E+99@GoogleMail.COM')).status, 409);
  ok(`[${mode}] degenerate Gmail local refused (400)`, (await reg('..+tag@gmail.com')).status, 400);

  ok(`[${mode}] non-Gmail dotted account registers`, (await reg('jane.doe@example.com')).status, 200);
  ok(`[${mode}] non-Gmail dotless account is distinct and registers`, (await reg('janedoe@example.com')).status, 200);
  ok(`[${mode}] non-Gmail exact duplicate refused (409)`, (await reg('JANE.DOE@example.com')).status, 409);

  // Legacy cluster preservation: primary owns canonical_email_unique, secondary legacy
  // rows (like pcoinpcn+evtest1002/1003) keep canonical_email_unique = NULL.
  db.users.set('pcoinpcn@gmail.com', { email: 'pcoinpcn@gmail.com', canonical_email: 'pcoinpcn@gmail.com', canonical_email_unique: 'pcoinpcn@gmail.com' });
  db.users.set('pcoinpcn+evtest1002@gmail.com', { email: 'pcoinpcn+evtest1002@gmail.com', canonical_email: 'pcoinpcn@gmail.com', canonical_email_unique: null });
  db.users.set('pcoinpcn+evtest1003@gmail.com', { email: 'pcoinpcn+evtest1003@gmail.com', canonical_email: 'pcoinpcn@gmail.com', canonical_email_unique: null });

  ok(`[${mode}] new alias of legacy cluster refused (dot)`, (await reg('p.coinpcn@gmail.com')).status, 409);
  ok(`[${mode}] new alias of legacy cluster refused (+tag)`, (await reg('pcoinpcn+evtest1004@gmail.com')).status, 409);
  ok(`[${mode}] new alias of legacy cluster refused (googlemail)`, (await reg('pcoinpcn@googlemail.com')).status, 409);
  ok(`[${mode}] all 3 legacy rows preserved untouched`,
    [db.users.has('pcoinpcn@gmail.com'), db.users.has('pcoinpcn+evtest1002@gmail.com'), db.users.has('pcoinpcn+evtest1003@gmail.com')],
    [true, true, true]);
}

console.log('\natomic UNIQUE race protection on users.canonical_email_unique');
{
  const db = fakeDb({ migrated: true });
  // Simulate pre-check missing a concurrent insert by bypassing SELECT once.
  const origQuery = db.pool.query;
  let skipped = false;
  db.pool.query = async (sql, a) => {
    if (!skipped && /SELECT email FROM users WHERE canonical_email = \?/.test(sql)) {
      skipped = true;
      return [[]];
    }
    return origQuery(sql, a);
  };
  const CA = makeCanonicalAccount({ pool: db.pool, log: { warn() {} } });
  await CA.init();
  db.users.set('racer@gmail.com', { email: 'racer@gmail.com', canonical_email: 'racer@gmail.com', canonical_email_unique: 'racer@gmail.com' });
  const r = await CA.registerUser({ email: 'r.a.c.e.r+race@googlemail.com', salt: 's'.repeat(32), hash: 'h'.repeat(128), ip: '1.2.3.4', verifyRequired: true });
  ok('concurrent race hits UNIQUE(canonical_email_unique) -> 409', r.status, 409);
}

console.log('\nper-account buy/sell/pending/hourly caps aggregate across Gmail aliases only');
for (const migrated of [true, false]) {
  const mode = migrated ? 'migrated' : 'fallback';
  const db = fakeDb({ migrated });
  const CA = makeCanonicalAccount({ pool: db.pool, log: { warn() {} } });
  await CA.init();

  await CA.insertOrder(db.pool, {
    orderId: 'O1', email: 'buyer.one@gmail.com', usd: 50, address: 'pc1qtest',
    quotedPcn: '1000.00000000', quotedPrice: '0.0500000000', ip: '1.1.1.1', userAgent: 'ua',
  });
  await CA.insertOrder(db.pool, {
    orderId: 'O2', email: 'buyerone+2@googlemail.com', usd: 25, address: 'pc1qtest',
    quotedPcn: '500.00000000', quotedPrice: '0.0500000000', ip: '1.1.1.1', userAgent: 'ua',
  });
  await CA.insertOrder(db.pool, {
    orderId: 'O3', email: 'alice.smith@example.com', usd: 40, address: 'pc1qtest',
    quotedPcn: '800.00000000', quotedPrice: '0.0500000000', ip: '1.1.1.1', userAgent: 'ua',
  });

  ok(`[${mode}] accountBoughtPcn sums across dot, +tag, and googlemail`,
    await CA.accountBoughtPcn('b.u.y.e.r.o.n.e+check@gmail.com', 7), 1500);
  ok(`[${mode}] pendingOrdersFor sees both Gmail alias orders`,
    (await CA.pendingOrdersFor('buyerone@gmail.com')).length, 2);
  ok(`[${mode}] recentOrdersLastHour sees both Gmail alias orders`,
    await CA.recentOrdersLastHour('buyerone@googlemail.com'), 2);
  ok(`[${mode}] non-Gmail dotted account stays separate from dotless`,
    [await CA.accountBoughtPcn('alice.smith@example.com', 7), await CA.accountBoughtPcn('alicesmith@example.com', 7)],
    [800, 0]);

  await CA.insertSell(db.pool, { sellId: 'S1', email: 'seller.a@gmail.com', pcn: 100, usd: 15 });
  await CA.insertSell(db.pool, { sellId: 'S2', email: 'sellera+2@googlemail.com', pcn: 100, usd: 10 });
  await CA.insertSell(db.pool, { sellId: 'S3', email: 'bob.jones@example.com', pcn: 100, usd: 12 });

  ok(`[${mode}] soldTodayUsd sums across dot, +tag, and googlemail`,
    await CA.soldTodayUsd('s.e.l.l.e.r.a+x@gmail.com'), 25);
  ok(`[${mode}] soldTodayUsd keeps non-Gmail dotted accounts separate`,
    [await CA.soldTodayUsd('bob.jones@example.com'), await CA.soldTodayUsd('bobjones@example.com')],
    [12, 0]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
