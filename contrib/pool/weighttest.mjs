// Let a real node judge a full block that pays a hundred miners.
//
//   BITCOIND=/path/to/bitcoind VALIDATOR=/path/to/validate node weighttest.mjs
//   POOL=/other/pool.mjs ...       the same on another copy of the pool
//
// servertest.mjs checks the arithmetic; only a node can say that the block it
// gives is valid. This starts a private regtest node (own directory, no network),
// fills its mempool past what fits in a block, and mines one through pool.mjs.
// About 30 seconds, about 600 MB of memory. Everything is removed at the end.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const POOL = process.env.POOL || fileURLToPath(new URL('./pool.mjs', import.meta.url));
const { Store } = await import(new URL('./store.mjs', pathToFileURL(POOL)));
const BITCOIND = process.env.BITCOIND || 'bitcoind';
const VALIDATOR = process.env.VALIDATOR || fileURLToPath(new URL('./build/validate', import.meta.url));
const SQLITE3 = process.env.SQLITE3 || 'sqlite3';
const RPC = Number(process.env.TEST_PORT || 25443);
const MINERS = 100;

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poolweight-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const agent = new http.Agent({ keepAlive: true });
const rpc = (method, ...params) => new Promise((resolve, reject) => {
  const body = JSON.stringify({ id: 1, method, params });
  const q = http.request({ host: '127.0.0.1', port: RPC, method: 'POST', auth: 'test:test', agent, headers: { 'content-length': Buffer.byteLength(body) } }, (res) => {
    let d = ''; res.on('data', (x) => { d += x; }); res.on('error', reject);
    res.on('end', () => { const j = JSON.parse(d); if (j.error) reject(new Error(`${method}: ${j.error.message}`)); else resolve(j.result); });
  });
  q.on('error', reject); q.end(body);
});

const node = spawn(BITCOIND, ['-regtest', `-datadir=${DIR}`, `-rpcport=${RPC}`, '-rpcuser=test', '-rpcpassword=test',
  '-listen=0', '-connect=0', '-dnsseed=0', '-fixedseeds=0', '-datacarriersize=100000', '-dbcache=50', '-printtoconsole=0', '-server=1', '-disablewallet=0'],
{ stdio: 'ignore' });
let pool = null, store = null, code = 1;
try {
  for (let i = 0; ; i++) { try { await rpc('getblockcount'); break; } catch (e) { if (i > 100) throw e; await sleep(200); } }
  await rpc('createwallet', 't');
  const mine = await rpc('getnewaddress', '', 'bech32');
  for (let i = 0; i < 6; i++) await rpc('generatetoaddress', 17, mine);

  // One coin becomes 20, each of which pays for one transaction below.
  const [coin] = await rpc('listunspent');
  const outs = [];
  for (let i = 0; i < 20; i++) outs.push({ [await rpc('getnewaddress', '', 'bech32')]: 0.99 });
  const send = async (inputs, outputs) => {
    const signed = await rpc('signrawtransactionwithwallet', await rpc('createrawtransaction', inputs, outputs));
    return rpc('sendrawtransaction', signed.hex, 0);
  };
  await send([{ txid: coin.txid, vout: coin.vout }], outs);
  await rpc('generatetoaddress', 1, mine);
  const coins = (await rpc('listunspent', 1, 1)).filter((c) => c.amount === 0.99);
  const back = await rpc('getnewaddress', '', 'bech32');
  // Ten of 380,500 weight units, one of 180,500 and eight of 720: 3,991,000, just
  // under the 3,992,000 a node fills. The payouts below then need 13,300 more.
  const sizes = [...Array(10).fill(95000), 45000, ...Array(8).fill(60)];
  for (const [i, n] of sizes.entries()) {
    const c = coins[i];
    await send([{ txid: c.txid, vout: c.vout }], [{ data: '00'.repeat(n) }, { [back]: Number((0.98 - i / 1e6).toFixed(6)) }]);
  }
  const t = await rpc('getblocktemplate', { rules: ['segwit'] });
  if (t.transactions.length !== sizes.length) throw new Error(`the node offers ${t.transactions.length} of ${sizes.length} transactions; the block is not full`);
  console.log(`the node offers ${t.transactions.length} transactions weighing ${t.transactions.reduce((a, x) => a + x.weight, 0)}; the limit for a block is ${t.weightlimit}`);

  // A hundred miners in the window, then the pool itself.
  store = new Store({ path: path.join(DIR, 'pool.sqlite'), sqlite3: SQLITE3, feeBasisPoints: 200, windowMultiplier: 2, maturity: 100 });
  await store.open();
  const poolAddress = await rpc('getnewaddress', '', 'bech32');
  for (let i = 0; i < MINERS; i++) {
    await store.recordShare({ at: Date.now(), miner: await rpc('getnewaddress', '', 'bech32'), session: 's', jobId: 'seed' + i, nonce: '00000000', height: 100, targetHex: '7f' + 'ff'.repeat(31) });
  }
  const cfg = path.join(DIR, 'pool.json');
  fs.writeFileSync(cfg, JSON.stringify({
    bind: '127.0.0.1', port: RPC + 1, poolAddress, hrp: poolAddress.slice(0, poolAddress.lastIndexOf('1')), feePercent: 2, allowlist: [],
    rpc: { host: '127.0.0.1', port: RPC, user: 'test', pass: 'test' }, validator: VALIDATOR, templatePollMs: 500,
    db: path.join(DIR, 'pool.sqlite'), sqlite3: SQLITE3, pplns: { windowMultiplier: 1000, maturity: 100 },
    vardiff: { startFactor: 1, minFactor: 1, maxFactor: 1, targetSeconds: 15, retuneSeconds: 3600 },
  }));
  pool = spawn(process.execPath, [POOL, '--config', cfg], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const s of [pool.stdout, pool.stderr]) s.on('data', (d) => { log += d; });
  for (let i = 0; !/listening on/.test(log); i++) { if (i > 200) throw new Error('the pool did not start:\n' + log); await sleep(100); }

  const before = await rpc('getblockcount');
  const sock = net.connect(RPC + 1, '127.0.0.1');
  sock.setEncoding('utf8');
  const lines = []; let buf = '';
  sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const ask = async (m) => { sock.write(JSON.stringify(m) + '\n'); for (;;) { const i = lines.findIndex((x) => x.id === m.id); if (i >= 0) return lines.splice(i, 1)[0]; await sleep(10); } };
  const { result } = await ask({ id: 1, method: 'login', params: { login: poolAddress, pass: 'x' } });
  for (let n = 0; n < 200 && !/BLOCK ACCEPTED|block REJECTED/.test(log); n++) {
    await ask({ id: 100 + n, method: 'submit', params: { job_id: result.job.job_id, nonce: n.toString(16).padStart(8, '0') } });
  }
  sock.destroy();
  const verdict = log.split('\n').filter((l) => /BLOCK ACCEPTED|block REJECTED|left out/.test(l));
  for (const l of verdict.slice(0, 3)) console.log('pool: ' + l);
  const after = await rpc('getblockcount');
  if (after !== before + 1) throw new Error(`the node did not take the block (still at ${after})`);
  const b = await rpc('getblock', await rpc('getbestblockhash'), 2);
  const paid = b.tx[0].vout.filter((o) => o.value > 0).length;
  console.log(`the node accepted a block of ${b.weight} weight units, ${b.nTx} transactions, paying ${paid} addresses`);
  if (paid !== MINERS + 1) throw new Error(`expected ${MINERS + 1} addresses paid`);
  code = 0;
} catch (e) {
  console.log(String(e.message || e));
} finally {
  if (pool) pool.kill();
  if (store) store.close();
  const gone = new Promise((r) => node.on('exit', r));
  node.kill();
  await Promise.race([gone, sleep(15000)]);
  fs.rmSync(DIR, { recursive: true, force: true });
}
console.log(code === 0 ? 'PASS' : 'FAIL');
process.exit(code);
