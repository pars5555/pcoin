// node contrib/admin-panel/owner-actions-test.mjs
//
// The one message that tells the owner what is waiting. Two ways it can fail him: it says
// "nothing needs you now" while something does, and it keeps quiet about something it
// saw. Both happened (see below). decide() is pure, so this needs no network; importing
// the file must not run it either.
import assert from 'node:assert/strict';
import { decide } from './owner-actions.mjs';
import { needsYou } from './needs-you.mjs';

let n = 0, bad = 0;
const check = (name, fn) => {
  try { fn(); n += 1; console.log('  ok  ', name); } catch (e) { bad += 1; console.log('  FAIL', name, '\n      ', String(e.message).split('\n').slice(0, 6).join('\n       ')); }
};
const T = 1_800_000_000, RUN = 900;                 // the timer runs every 15 minutes
const wd = { sev: 'action', title: '3 withdrawals waiting for you to pay', href: '/exchange?view=withdrawals', src: 'exchange' };
const blindEx = { sev: 'warn', title: 'Exchange could not be read', href: '/exchange', src: 'exchange', unread: true, settle: 2 };
/** Run it as the timer does: what was kept from one run is what the next one starts with. */
const chain = (st, runs) => runs.map(({ found, sent = true, ...o }, i) => {
  const d = decide({ found, st, now: T + i * RUN, ...o });
  st = d.say && !sent ? d.onFail : d.state;
  return { say: d.say, st, log: d.log.join(' | ') };
});

check('something new is said once, then not again until it changes', () => {
  const r = chain({}, [{ found: [wd] }, { found: [wd] }, { found: [wd, { ...wd, title: 'A second thing' }] }]);
  assert.match(r[0].say.subject, /needs you: 3 withdrawals waiting/); assert.match(r[0].say.body, /What to do: Send the USDT or PCN/);
  assert.equal(r[1].say, null);
  assert.match(r[2].say.subject, /2 thing\(s\) to do now/);
});
check('an unchanged list is repeated after 12 hours', () => {
  const first = decide({ found: [wd], st: {}, now: T });
  assert.equal(decide({ found: [wd], st: first.state, now: T + 11.9 * 3600 }).say, null);
  assert.ok(decide({ found: [wd], st: first.state, now: T + 12.1 * 3600 }).say);
});
check('when it is really done, "nothing needs you" is said once and names what was done', () => {
  const r = chain({}, [{ found: [wd] }, { found: [] }, { found: [] }]);
  assert.match(r[1].say.subject, /nothing needs you now/); assert.match(r[1].say.body, /3 withdrawals waiting/);
  assert.equal(r[2].say, null);
});
check('a source that did not answer has not said "done": no all-clear, the item stays', () => {
  const r = chain({}, [{ found: [wd] }, { found: [blindEx] }, { found: [blindEx] }, { found: [wd] }, { found: [] }]);
  assert.equal(r[1].say, null, 'one failed read says nothing'); assert.match(r[1].log, /keeping "3 withdrawals/);
  assert.match(r[2].say.body, /3 withdrawals waiting/, 'two in a row: say it could not be read, with the old item still on the list');
  assert.match(r[2].say.body, /Could not be checked again just now/); assert.match(r[2].say.body, /Exchange could not be read/);
  assert.doesNotMatch(r[3].say ? r[3].say.subject : '', /nothing needs you/);
  assert.match(r[4].say.subject, /nothing needs you now/);
});
check('another source going quiet does not hold an item that is really done', () => {
  const blindDesk = { sev: 'warn', title: 'Wrap desk work list could not be read', src: 'wrapdesk', unread: true, settle: 2 };
  const r = chain({}, [{ found: [wd] }, { found: [blindDesk] }]);
  assert.match(r[1].say.subject, /nothing needs you now/);
});
check('the check of the services itself failing keeps their items, not the exchange\'s', () => {
  const market = { sev: 'action', title: 'market.pc.am: 2 orders need review', src: 'market' };
  const failed = { sev: 'warn', title: 'The services could not be checked', src: 'services', settle: 2, unread: true };
  const r = chain({}, [{ found: [wd, market] }, { found: [failed], servicesFailed: true }]);
  assert.match(r[1].say.body, /2 orders need review/); assert.doesNotMatch(r[1].say.body, /3 withdrawals/);
});
check('the state the version before this one left behind works too', () => {
  const old = { sig: 'abc', at: T - RUN, count: 1, titles: ['3 withdrawals waiting for you to pay'], streak: {} };
  assert.doesNotMatch((decide({ found: [blindEx], st: old, now: T }).say || { subject: '' }).subject, /nothing needs you/);
  assert.match(decide({ found: [], st: old, now: T }).say.subject, /nothing needs you now/);
});
check('a message Telegram refused is tried again on the next run', () => {
  const r = chain({}, [{ found: [wd], sent: false }, { found: [wd] }, { found: [], sent: false }, { found: [] }, { found: [] }]);
  assert.ok(r[1].say); assert.match(r[3].say.subject, /nothing needs you now/); assert.equal(r[4].say, null);
});
check('an item whose title changes on every run still gets through on its second one', () => {
  // "No new block for 47 minutes", then "for 62 minutes": counted by title, this could never
  // be seen twice in a row, so a stopped chain was never reported here.
  const quiet = (min) => needsYou({ svcs: [{ slug: 'explorer', name: 'explorer', status: 'ok', notes: [], rows: [['Tip age', `${min} min`]] }] }).filter((i) => /block/i.test(i.title));
  const a = quiet(200), b = quiet(215);
  assert.equal(a.length, 1, 'needs-you.mjs reports a chain that has been quiet for 200 minutes');
  assert.notEqual(a[0].title, b[0].title);
  const r = chain({}, [{ found: a }, { found: b }, { found: quiet(230) }]);
  assert.equal(r[0].say, null); assert.match(r[1].say.body, /block/i); assert.equal(r[2].say, null, 'and once, not every 15 minutes');
});
console.log(bad ? `${bad} FAILED, ${n} passed` : `ALL ${n} CHECKS PASSED`);
process.exit(bad ? 1 : 0);
