// Run the real pool.mjs against a node and a validator that this file controls.
//
//   node servertest.mjs            (sqlite3 on PATH, or SQLITE3=/path/to/sqlite3)
//   POOL=/other/pool.mjs node servertest.mjs     the same checks on another copy
//
// No chain, no RandomX, about 20 seconds. Each case starts its own pool on its
// own ports, and they run at the same time.
//
// The node is an HTTP server that answers the calls the pool makes; the validator
// is a script that speaks validate.cpp's --serve protocol and decides by the
// nonce's first byte, so a test can send a good share, a bad one, or a block:
//     00..ef  a share        f0..fe  hashes to nothing        ff  a block
// (The pool also tries a nonce back to front, so a bad one is bad at both ends.)

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { addressToScript, buildCoinbase, fitTemplate, witnessCommitmentFor } from './block.mjs';

const POOL = process.env.POOL || fileURLToPath(new URL('./pool.mjs', import.meta.url));
const { Store } = await import(new URL('./store.mjs', pathToFileURL(POOL)));
const SQLITE3 = process.env.SQLITE3 || 'sqlite3';
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'poolserver-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256d = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();

let pass = 0, fail = 0;
const ok = (cond, name, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? '  --  ' + detail : ''}`); }
};

const POOL_ADDR = 'pc1qlvw6kx8wkcz8f6p0d6kswv69fjt33ll079f64e';
const BITS = '1f0fffff';                         // the powLimit: 4096 hashes a block
const VALIDATOR = path.join(DIR, 'validator.mjs');
fs.writeFileSync(VALIDATOR, `#!${process.execPath}
import readline from 'node:readline';
process.stderr.write('ready\\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const kind = parseInt(l.slice(152, 154), 16);
  console.log(kind === 0xff ? 'ok ' + '0'.repeat(64) : kind >= 0xf0 ? 'no ' + 'f'.repeat(64) : 'ok 00ff' + 'f'.repeat(60));
});
`, { mode: 0o755 });

// bech32 / bech32m, only to make addresses the pool will accept.
function segwitAddress(version, program) {
  const CH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const data = [version];
  let acc = 0, bits = 0;
  for (const b of program) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; data.push((acc >> bits) & 31); } }
  if (bits) data.push((acc << (5 - bits)) & 31);
  const polymod = (v) => { let c = 1; for (const x of v) { const t = c >>> 25; c = (((c & 0x1ffffff) << 5) ^ x) >>> 0; for (let i = 0; i < 5; i++) if ((t >>> i) & 1) c = (c ^ GEN[i]) >>> 0; } return c; };
  const hrp = [3, 3, 0, 16, 3];                  // "pc" expanded
  const m = (polymod([...hrp, ...data, 0, 0, 0, 0, 0, 0]) ^ (version ? 0x2bc830a3 : 1)) >>> 0;
  for (let i = 0; i < 6; i++) data.push((m >>> (5 * (5 - i))) & 31);
  return 'pc1' + data.map((x) => CH[x]).join('');
}
const minerAddress = (n) => segwitAddress(0, createHash('ripemd160').update('miner' + n).digest());
const pcz = (n) => segwitAddress(2, createHash('sha256').update('pq' + n).digest());

let port = Number(process.env.TEST_PORT || 23400);

/** A node. `n` holds what it answers; a test changes it while the pool runs. */
async function fakeNode(over = {}) {
  const n = {
    height: 101, prev: 'ab'.repeat(32), txs: [], fees: 0, hashes: new Map(), submitted: [],
    submitReply: null, cut: null, whitelistDeployment: false, weightlimit: 4000000, ...over,
  };
  n.template = () => ({
    version: 0x20000000, previousblockhash: n.prev, transactions: n.txs,
    coinbasevalue: 5000000000 + n.txs.reduce((a, x) => a + x.fee, 0),
    curtime: 1790000000, bits: BITS, height: n.height, weightlimit: n.weightlimit,
    default_witness_commitment: witnessCommitmentFor(n.txs),
  });
  const answer = ({ method, params }) => {
    if (method === 'getblocktemplate') return n.template();
    if (method === 'getblockchaininfo') return { chain: 'main', blocks: n.height - 1, difficulty: 1, time: 1, mediantime: 1 };
    if (method === 'getblockhash') { const h = n.hashes.get(Number(params[0])); if (!h) throw new Error('Block height out of range'); return h; }
    if (method === 'submitblock') { n.submitted.push(params[0]); return n.submitReply; }
    if (method === 'getdeploymentinfo') return { deployments: { pqv2: { active: false } } };
    return 1;
  };
  n.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const q = JSON.parse(body);
      const one = (r) => { try { return { id: r.id, result: answer(r), error: null }; } catch (e) { return { id: r.id, result: null, error: { code: -8, message: e.message } }; } };
      if (q.method === 'getdeploymentinfo' && !n.whitelistDeployment) { res.writeHead(403); return res.end(); }
      const out = JSON.stringify(Array.isArray(q) ? q.map(one) : one(q));
      if (n.cut === q.method) {                    // half an answer, then gone
        n.cut = null;
        res.writeHead(200, { 'content-length': out.length });
        res.write(out.slice(0, 20));
        return setTimeout(() => res.destroy(), 50);
      }
      res.end(out);
    });
  });
  n.port = ++port;
  await new Promise((r) => n.server.listen(n.port, '127.0.0.1', r));
  return n;
}

/** Start a pool on its own ledger. `shares` are recorded before it starts. */
async function startPool(node, name, { shares = [], corrupt = false, cfg = {} } = {}) {
  const p = { log: '', port: ++port, db: path.join(DIR, `${name}.sqlite`) };
  const store = new Store({ path: p.db, sqlite3: SQLITE3, feeBasisPoints: 200, windowMultiplier: 2, maturity: 100 });
  await store.open();
  for (const [i, miner] of shares.entries()) {
    await store.recordShare({ at: Date.now(), miner, session: 's', jobId: 'seed' + i, nonce: '00000000', height: 100, targetHex: '000f' + 'f'.repeat(60) });
  }
  if (corrupt) await store.sql("UPDATE shares SET miner = miner || '|x';");
  p.store = store;
  const file = path.join(DIR, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({
    bind: '127.0.0.1', port: p.port, poolAddress: POOL_ADDR, hrp: 'pc', feePercent: 2, allowlist: [],
    rpc: { host: '127.0.0.1', port: node.port, user: 'u', pass: 'p' }, validator: VALIDATOR,
    templatePollMs: 200, db: p.db, sqlite3: SQLITE3, pplns: { windowMultiplier: 2, maturity: 100 },
    vardiff: { startFactor: 1, minFactor: 1, maxFactor: 4, targetSeconds: 15, retuneSeconds: 3600 },
    maxConnsPerIp: 5000, ...cfg,
  }));
  p.proc = spawn(process.execPath, [POOL, '--config', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.proc.stdout.on('data', (d) => { p.log += d; });
  p.proc.stderr.on('data', (d) => { p.log += d; });
  p.stop = async () => { p.proc.kill(); store.close(); node.server.close(); node.server.closeAllConnections(); };
  p.until = async (re, ms = 5000) => { for (let i = 0; i < ms / 50; i++) { if (re.test(p.log)) return true; await sleep(50); } return false; };
  return p;
}

/** A miner: one socket, answers matched by id, pushed jobs kept in `jobs`. */
function connect(p) {
  return new Promise((resolve) => {
    const m = { jobs: [], closed: false, wait: new Map(), id: 0 };
    let buf = '';
    m.sock = net.connect(p.port, '127.0.0.1', () => resolve(m));
    m.sock.setEncoding('utf8');
    m.sock.on('error', () => { m.closed = true; resolve(m); });
    m.sock.on('close', () => { m.closed = true; for (const r of m.wait.values()) r({ closed: true }); m.wait.clear(); });
    m.sock.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const x = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (x.method === 'job') m.jobs.push(x.params);
        else { const r = m.wait.get(x.id); m.wait.delete(x.id); if (r) r(x); }
      }
    });
    m.ask = (method, params = {}) => new Promise((r) => {
      if (m.closed) return r({ closed: true });
      setTimeout(() => r({ timeout: true }), 10000).unref();
      m.wait.set(++m.id, r); m.sock.write(JSON.stringify({ id: m.id, method, params }) + '\n');
    });
    m.login = async (addr) => { const r = await m.ask('login', { login: addr, pass: 'x' }); if (r.result?.job) m.jobs.push(r.result.job); return r; };
    m.submit = (nonce) => m.ask('submit', { job_id: m.jobs.at(-1)?.job_id, nonce });
  });
}

/** What a submitted block really contains, read from its bytes. */
function parseBlock(hex) {
  const b = Buffer.from(hex, 'hex');
  let o = 80;
  const vi = () => { const v = b[o++]; if (v < 0xfd) return v; if (v === 0xfd) { o += 2; return b.readUInt16LE(o - 2); } o += 4; return b.readUInt32LE(o - 4); };
  const skip = () => { const len = vi(); o += len; };
  const count = vi();
  const start = o;
  o += 4 + 2;                                      // version, segwit marker and flag
  vi(); o += 36; skip(); o += 4;                   // the one input
  const outs = [];
  for (let n = vi(); n > 0; n--) { const value = b.readBigUInt64LE(o); o += 8; const len = vi(); outs.push({ value, script: b.subarray(o, o + len) }); o += len; }
  const stripped = o - start - 2 + 4;              // no marker/flag, plus the locktime
  vi(); skip(); o += 4;                            // one witness item, locktime
  return { count, outs, coinbaseWeight: stripped * 3 + (o - start), header: b.subarray(0, 80), bytes: b.length };
}

const cases = {
  // One search, one credit: every job has to be different work.
  async 'every job is different work'() {
    const node = await fakeNode();
    const p = await startPool(node, 'unique');
    await p.until(/listening on/);
    const m = await connect(p);
    await m.login(minerAddress(1));
    const blobs = new Set();
    let asked = 0;
    for (let round = 0; round < 70; round++) {
      const got = await Promise.all(Array.from({ length: 1000 }, () => m.ask('getjob')));
      for (const g of got) { asked++; blobs.add(g.result.blob); }
    }
    ok(blobs.size === asked, `one session, ${asked} jobs, all different`, `${asked - blobs.size} were handed out twice`);
    const first = new Set();
    for (let round = 0; round < 12; round++) {
      const ms = await Promise.all(Array.from({ length: 100 }, () => connect(p)));
      for (const r of await Promise.all(ms.map((x) => x.login(minerAddress(2))))) first.add(r.result.job.blob);
      for (const x of ms) x.sock.destroy();
    }
    ok(first.size === 1200, '1200 sessions, no two given the same work', `${1200 - first.size} repeats`);
    await p.stop();
  },

  // A window that cannot be read must not become "the pool keeps everything".
  async 'no work goes out until the payout window has been read'() {
    const node = await fakeNode();
    const p = await startPool(node, 'hold', { shares: [minerAddress(1), minerAddress(2)], corrupt: true });
    await p.until(/listening on|HOLDING jobs/);
    await sleep(600);
    let m = await connect(p);
    let r = m.closed ? {} : await m.login(minerAddress(3));
    ok(!r.result?.job, 'nobody is given a job while it cannot be read');
    if (r.result?.job) {
      await m.submit('ff000001');
      const b = parseBlock(node.submitted[0]);
      console.log(`        (it paid ${b.outs.filter((x) => x.value > 0n).length} address(es): the pool alone)`);
    }
    await p.store.sql("UPDATE shares SET miner = replace(miner, '|x', '');");
    ok(await p.until(/listening on/), 'it opens once the window can be read');
    await sleep(500);
    m = await connect(p);
    r = await m.login(minerAddress(3));
    ok(Boolean(r.result?.job), 'and then gives out work');
    await m.submit('ff000002');
    const b = parseBlock(node.submitted.at(-1));
    ok(b.outs.filter((x) => x.value > 0n).length === 3, 'that pays both miners and the fee');
    await p.stop();
  },

  // An answer that arrives after its request was given up on.
  async 'a slow answer is not handed to the next question'() {
    const store = new Store({ path: path.join(DIR, 'late.sqlite'), sqlite3: SQLITE3, feeBasisPoints: 200, windowMultiplier: 2, maturity: 100 });
    await store.open();
    const slow = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<4000000) SELECT MAX(x) FROM c;';
    const e = await store.db.run(slow, 50).catch((x) => x);
    ok(e instanceof Error, 'the slow request is given up on', String(e?.rows));
    const [a, b] = await Promise.all([store.db.run('SELECT 41;'), store.db.run('SELECT 42;')]);
    ok(a.rows[0] === '41' && b.rows[0] === '42', 'the next two get their own answers', `got ${a.rows} and ${b.rows}`);
    store.close();
  },

  // A payout for every miner, in a full block.
  async 'a full block with many miners stays inside the weight limit'() {
    const miners = Array.from({ length: 150 }, (_, i) => minerAddress(i));
    const txs = [];
    for (let i = 0, left = 3991800; left > 0; i++) {
      const weight = Math.min(left, 40000);
      txs.push({ data: '00'.repeat(8), txid: createHash('sha256').update('t' + i).digest('hex'), hash: createHash('sha256').update('w' + i).digest('hex'), weight, fee: 1000 + i });
      left -= weight;
    }
    const node = await fakeNode({ txs });
    const p = await startPool(node, 'full', { shares: miners, cfg: { pplns: { windowMultiplier: 1000, maturity: 100 } } });
    await p.until(/listening on/);
    const m = await connect(p);
    await m.login(minerAddress(1));
    await m.submit('ff000001');
    const b = parseBlock(node.submitted[0]);
    const kept = b.count - 1;
    const weight = 4 * (80 + (b.count < 0xfd ? 1 : 3)) + b.coinbaseWeight + txs.slice(0, kept).reduce((a, x) => a + x.weight, 0);
    ok(b.outs.length === 152, 'it pays all 150 miners', `${b.outs.length} outputs`);
    ok(weight <= 4000000, `the block weighs ${weight}, limit 4000000`);
    ok(kept >= txs.length - 1, 'only one of the transactions had to go', `${txs.length - kept} left out`);
    const paid = b.outs.reduce((a, x) => a + x.value, 0n);
    const due = 5000000000n + txs.slice(0, kept).reduce((a, x) => a + BigInt(x.fee), 0n);
    ok(paid === due, 'it claims exactly the fees of the ones that stayed', `${paid} against ${due}`);
    ok(b.outs.at(-1).script.toString('hex') === witnessCommitmentFor(txs.slice(0, kept)), 'and commits to exactly those');
    await p.stop();
  },

  // "<address>.<worker>", as most mining programs send it.
  async 'a name for the rig does not change who is paid'() {
    const node = await fakeNode();
    const p = await startPool(node, 'worker');
    await p.until(/listening on/);
    const two = [await connect(p), await connect(p)];
    ok(Boolean((await two[0].login(minerAddress(1) + '.rig-1')).result?.job), 'an address with a rig name is let in');
    await two[1].login(minerAddress(1));
    await two[0].submit('00000001');
    await two[1].submit('00000002');
    const seen = await p.store.sql('SELECT miner, COUNT(*) FROM shares GROUP BY miner;');
    ok(seen.length === 1 && seen[0] === `${minerAddress(1)}|2`, 'both rigs count for the address alone', JSON.stringify(seen));
    const typo = minerAddress(1).slice(0, -1) + (minerAddress(1).endsWith('q') ? 'p' : 'q');
    const m = await connect(p);
    ok(/bad payout address/.test((await m.login(typo + '.rig-1')).error?.message || ''), 'a mistyped address is still refused');
    await p.stop();
  },

  // Work that costs the pool something and the sender nothing.
  async 'an address that sends mostly bad shares is dropped'() {
    const node = await fakeNode();
    const p = await startPool(node, 'bad');
    await p.until(/listening on/);
    const good = await connect(p);
    await good.login(minerAddress(1));
    for (let i = 0; i < 30; i++) await good.submit('00' + i.toString(16).padStart(6, '0'));
    const bad = await connect(p);
    await bad.login(minerAddress(2));
    let r, sent = 0;
    for (; sent < 55; sent++) r = await bad.submit('f0' + sent.toString(16).padStart(4, '0') + 'f0');
    ok(!r.closed && !bad.closed, 'one bad machine beside a working one is left alone');
    for (; sent < 400 && !r.closed && !/too many/.test(r.error?.message || ''); sent++) r = await bad.submit('f0' + sent.toString(16).padStart(4, '0') + 'f0');
    ok(/too many invalid shares/.test(r.error?.message || ''), 'mostly bad ones get it told and dropped', JSON.stringify(r));
    await sleep(200);
    ok(bad.closed, 'its connection is closed');
    const again = await connect(p);
    const l = await again.login(minerAddress(2));
    ok(Boolean(l.closed), 'and it cannot just come back');
    await p.stop();
  },

  // Half an answer from the node.
  async 'a broken-off answer does not stop new work'() {
    const node = await fakeNode({ hashes: new Map([[100, 'ab'.repeat(32)]]) });
    const p = await startPool(node, 'cut');
    await p.until(/listening on/);
    const m = await connect(p);
    await m.login(minerAddress(1));
    node.cut = 'getblocktemplate';
    for (let i = 0; i < 40 && node.cut; i++) await sleep(50);
    node.height = 102; node.prev = 'cd'.repeat(32);
    await sleep(1500);
    ok(m.jobs.at(-1).height === 102, 'the miner gets work for the next block', `still on ${m.jobs.at(-1).height}`);
    await p.stop();
  },

  // submitblock went through, its answer did not.
  async 'a found block is recorded even when its answer is lost'() {
    for (const how of ['duplicate', 'no answer']) {
      const node = await fakeNode();
      const p = await startPool(node, how.replace(' ', ''), { shares: [minerAddress(1)] });
      await p.until(/listening on/);
      const m = await connect(p);
      await m.login(minerAddress(1));
      if (how === 'duplicate') node.submitReply = 'duplicate'; else node.cut = 'submitblock';
      const job = m.jobs.at(-1);
      const h = Buffer.from(job.blob, 'hex'); Buffer.from('ff000001', 'hex').copy(h, 76);
      node.hashes.set(101, Buffer.from(sha256d(h)).reverse().toString('hex'));
      await m.submit('ff000001');
      const [blocks, payouts] = (await p.store.sql('SELECT (SELECT COUNT(*) FROM blocks), (SELECT COUNT(*) FROM payouts);'))[0].split('|');
      ok(blocks === '1' && Number(payouts) >= 1, `node says: ${how} -- the ledger has the block and its payouts`, `${blocks} block(s), ${payouts} payout(s)`);
      await p.stop();
    }
    const node = await fakeNode({ submitReply: 'inconclusive' });
    const p = await startPool(node, 'race', { shares: [minerAddress(1)] });
    await p.until(/listening on/);
    const m = await connect(p);
    await m.login(minerAddress(1));
    await m.submit('ff000001');
    ok(/LOST THE RACE/.test(p.log) && !/block REJECTED/.test(p.log), 'a block that came second is not reported as refused');
    ok((await p.store.sql('SELECT COUNT(*) FROM blocks;'))[0] === '0', 'and is not in the ledger');
    await p.stop();
  },

  // The node will not say whether the quantum-safe rule is active.
  async 'pc1z miners are let in from block 24000, not before'() {
    const node = await fakeNode({ height: 23999 });
    const p = await startPool(node, 'pq');
    await p.until(/listening on/);
    const before = await (await connect(p)).login(pcz(1));
    ok(/not active/.test(before.error?.message || ''), 'refused while block 23999 is being built', JSON.stringify(before).slice(0, 90));
    node.height = 24000; node.prev = 'cd'.repeat(32);
    await p.until(/next 24000/); await sleep(300);
    const after = await (await connect(p)).login(pcz(1));
    ok(Boolean(after.result?.job), 'accepted for block 24000', JSON.stringify(after).slice(0, 120));
    await p.stop();
  },
};

// The trimming on its own: nothing changes unless something has to.
{
  const script = addressToScript(POOL_ADDR, 'pc');
  const weigh = (n) => buildCoinbase({ height: 22000, script, pays: Array.from({ length: n }, () => ({ script, value: 1n })), extranonce: '00'.repeat(12), witnessCommitment: '6a24aa21a9ed' + '00'.repeat(32) }).weight;
  ok(weigh(57) === 492 + 57 * 124, 'a coinbase weighs 492 + 124 per pc1q output', String(weigh(57)));
  const small = { weightlimit: 4000000, transactions: [], coinbasevalue: 1, default_witness_commitment: '' };
  ok(fitTemplate(small, weigh(500)) === small, 'a template that fits is left exactly as it was');
  const tx = (i) => ({ txid: '00'.repeat(32), hash: createHash('sha256').update('x' + i).digest('hex'), weight: 1000, fee: 7 });
  const t = { weightlimit: 10000, transactions: [tx(1), tx(2), tx(3)], coinbasevalue: 5000000021, default_witness_commitment: 'not ours' };
  let threw = false;
  try { fitTemplate(t, 8000); } catch { threw = true; }
  ok(threw, "it refuses to trim when it cannot reproduce the node's commitment");
}

const only = process.env.ONLY;
await Promise.all(Object.entries(cases).filter(([name]) => !only || name.includes(only)).map(async ([name, run]) => {
  const late = sleep(40000).then(() => { throw new Error('not finished after 40 s'); });
  try { await Promise.race([run(), late]); } catch (e) { ok(false, name, `threw ${e.stack?.split('\n').slice(0, 3).join(' ')}`); }
}));
fs.rmSync(DIR, { recursive: true, force: true });
console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
