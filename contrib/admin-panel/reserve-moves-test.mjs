// /reserve-moves: a move is registered before it is made -- or afterwards, to explain a fall the
// solvency watcher has open. `node reserve-moves-test.mjs`. Files in a temp folder, no server.
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'reserve-moves-'));
process.env.SOLVENCY_PLANS = join(dir, 'plans.json');
process.env.SOLVENCY_STATE = join(dir, 'solvency.json');
const { reserveMovesAction, reserveMovesPage } = await import('./reserve-moves.mjs');

let failed = 0;
const check = (cond, what) => { console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failed++; };
const state = (s) => writeFileSync(process.env.SOLVENCY_STATE, JSON.stringify({ supply: 40000, plans_used: {}, ...s }));
const plans = () => (existsSync(process.env.SOLVENCY_PLANS) ? JSON.parse(readFileSync(process.env.SOLVENCY_PLANS, 'utf8')).plans : []);
const add = (pcn, code = true) => reserveMovesAction(new URLSearchParams({ step: 'add', pcn: String(pcn), hours: '24', note: 'surplus' }),
  { verifyCode: () => (code ? { ok: true } : { ok: false, why: 'Wrong code.' }) });
const page = () => reserveMovesPage({ base: '' });

try {
  state({ core_pcn: 56000, total_pcn: 56000, drop: null });
  check(!add('5000').bad && plans().length === 1, 'a move inside the surplus is registered in advance');
  check(add('6500').bad && plans().length === 1, 'one that would break the backing is refused');
  check(!page().includes('Unexplained fall'), 'no open fall: nothing about one on the page');

  // 6,000 left with no plan: 50,000 stay, so the surplus is now 0 and the old rule refused the
  // one amount that closes the alert.
  state({ core_pcn: 50000.5, total_pcn: 50000.5, drop: { from: 56000.5, low: 50000.5, since: 1797000000 } });
  check(page().includes('Unexplained fall') && page().includes('6000.00000000 PCN'), 'the page shows the open fall and its exact amount');
  check(add('6000', false).bad && plans().length === 1, 'explaining it needs the authenticator code too');
  const r = add('6000');
  check(!r.bad && plans().length === 2 && /explains the 6000\.00000000 PCN/.test(r.flash), 'the missing amount can be registered afterwards');
  check(add('5000').bad, 'any other amount above the surplus is still refused');

  state({ core_pcn: 49000, total_pcn: 49000, drop: { from: 56000, low: 49000, since: 1797000000 } });
  check(add('7000').bad && plans().length === 2, 'a fall that broke the backing cannot be explained away');
  state({ core_pcn: 56000, total_pcn: 56000, drop: { from: 'x' } });
  check(!page().includes('Unexplained fall'), 'a damaged record shows no fall instead of NaN');
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
