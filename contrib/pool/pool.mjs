// PCoin mining pool — jobs, shares, PPLNS, and payouts made BY THE COINBASE.
//
//   *** THIS POOL HOLDS NO WALLET, NO PRIVATE KEY, AND HAS NO SEND PATH. ***
//
// Miners connect, get work, and submit shares. Every accepted share is written
// to SQLite before the miner is told "OK". When the pool builds a template it
// splits that block's reward across the PPLNS window and emits ONE COINBASE
// OUTPUT PER MINER, so the block itself pays them. There is nothing to send
// afterwards and no float for an operator to hold or lose.
//
// What that buys, beyond not holding anyone's money:
//
//   * idempotency stops being a database constraint and becomes a property of
//     the chain -- a block either exists or it does not, so a retry cannot pay
//     twice and a lost response resolves nothing
//   * an orphaned block reverses itself; there is no credit to claw back
//   * a miner can verify its own payment inside the block it helped find,
//     without trusting this pool's bookkeeping
//
// The cost, stated plainly: the split is fixed when the TEMPLATE is built,
// because the coinbase is committed to by the merkle root. A share submitted a
// second before a block lands may be paid by the NEXT block instead. Nothing is
// lost, only deferred. And a miner owed less than the dust limit is left out of
// that block and accumulates instead -- see buildPayoutOutputs().
//
// Read the ledger with:  node payouts.mjs --config pool.config.json
//
//   node pool.mjs --config pool.config.json
//
// PROTOCOL — Monero's stratum-like convention, JSON per line over TCP, rather
// than something invented here. Existing RandomX mining software speaks it and
// anyone who has run a Monero pool can read this.
//
//   -> {"id":1,"method":"login","params":{"login":"<payout address>","pass":"x"}}
//   <- {"id":1,"result":{"id":"<session>","job":{...},"status":"OK"}}
//   -> {"id":2,"method":"submit","params":{"id":"<session>","job_id":"..","nonce":"xxxxxxxx"}}
//   <- {"id":2,"result":{"status":"OK"}}   or   {"id":2,"error":{"code":-1,"message":".."}}
//   <- {"jsonrpc":"2.0","method":"job","params":{...}}          pushed on new tip
//
// The job carries the 80-byte header as hex with the nonce field zeroed, plus
// the share target. A miner writes its nonce at offset 76 and hashes.

import net from 'node:net';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  addressToScript, assertBech32Checksum, buildCoinbase, merkleRoot, buildHeader,
  serializeBlock, bitsToTarget, scaleTarget, sha256d, nextDiffFactor, maxFactorForWeight,
  isPqV2Script, dustLimitForAddress, fitTemplate, PQ_V2_ACTIVATION_HEIGHT,
} from './block.mjs';
import { Store, loadConfig, pcn, buildPayoutOutputs } from './store.mjs';
import { createApi } from './api.mjs';

// ── config ──────────────────────────────────────────────────────────────────
const cfgPath = process.argv.includes('--config')
  ? process.argv[process.argv.indexOf('--config') + 1]
  : new URL('./pool.config.json', import.meta.url).pathname;
const CFG = loadConfig(cfgPath);

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ── the node ────────────────────────────────────────────────────────────────
// Speak HTTP JSON-RPC over a keep-alive Agent when credentials are known
// (from CFG.rpc or parsed from CFG.cliCommand -conf=<file>), falling back to
// shelling out to bitcoin-cli when only CLI command is provided (e.g. docker exec
// in regtest tests). Direct HTTP avoids per-call process clone/exec overhead and
// supports JSON-RPC batching, turning thousands of getblockhash calls into a
// few milliseconds of keep-alive HTTP requests.
const cliExecFile = (args) => new Promise((res, rej) => {
  execFile(CFG.cliCommand[0], [...CFG.cliCommand.slice(1), ...args],
    { maxBuffer: 64 * 1024 * 1024 }, (e, out, err) => e ? rej(new Error(err || e.message)) : res(out.trim()));
});

function parseConfFile(filePath) {
  try {
    const content = readFileSync(filePath, 'utf8');
    const conf = {};
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      conf[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    return conf;
  } catch {
    return null;
  }
}

function resolveRpcConfig(cfg) {
  if (cfg.rpc && cfg.rpc.user && cfg.rpc.pass) {
    return {
      host: cfg.rpc.host || '127.0.0.1',
      port: Number(cfg.rpc.port) || 9443,
      user: cfg.rpc.user,
      pass: cfg.rpc.pass,
    };
  }
  if (Array.isArray(cfg.cliCommand)) {
    for (const arg of cfg.cliCommand) {
      if (arg.startsWith('-conf=')) {
        const confPath = arg.slice(6);
        const parsed = parseConfFile(confPath);
        if (parsed && parsed.rpcuser && parsed.rpcpassword) {
          return {
            host: parsed.rpcconnect || '127.0.0.1',
            port: Number(parsed.rpcport) || 9443,
            user: parsed.rpcuser,
            pass: parsed.rpcpassword,
          };
        }
      }
    }
  }
  return null;
}

const rpcConfig = resolveRpcConfig(CFG);
const rpcAgent = rpcConfig ? new http.Agent({ keepAlive: true, maxSockets: 10, timeout: 30000 }) : null;
const rpcAuth = rpcConfig ? 'Basic ' + Buffer.from(`${rpcConfig.user}:${rpcConfig.pass}`).toString('base64') : null;

function httpRpcRequest(payload) {
  return new Promise((resolve, reject) => {
    if (!rpcConfig) return reject(new Error('RPC not configured'));
    const body = JSON.stringify(payload);
    const req = http.request({
      hostname: rpcConfig.host,
      port: rpcConfig.port,
      path: '/',
      method: 'POST',
      agent: rpcAgent,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Authorization': rpcAuth,
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      // A reply that breaks off half-way never reaches 'end'. Without this the
      // caller waited for ever, and for refreshTemplate that meant no new work
      // for anybody until the pool was restarted.
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode === 401) return reject(new Error('RPC unauthorized (401)'));
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error(`RPC response parse error: ${e.message} (status ${res.statusCode})`)); }
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('RPC request timed out after 15s')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function formatRpcParams(method, rawParams) {
  if (!rawParams || !rawParams.length) return [];
  if (method === 'getblockhash') return [Number(rawParams[0])];
  if (method === 'getblocktemplate') {
    if (typeof rawParams[0] === 'string' && rawParams[0].startsWith('{')) {
      try { return [JSON.parse(rawParams[0])]; } catch { return rawParams; }
    }
  }
  return rawParams;
}

async function httpRpcCall(method, params) {
  const resp = await httpRpcRequest({
    jsonrpc: '1.0',
    id: 'pool',
    method,
    params,
  });
  if (resp.error) {
    const msg = resp.error.message || JSON.stringify(resp.error);
    throw new Error(`RPC ${method} error: ${msg}`);
  }
  return resp.result;
}

const cli = async (args) => {
  if (rpcConfig) {
    try {
      const method = args[0];
      const params = formatRpcParams(method, args.slice(1));
      const res = await httpRpcCall(method, params);
      if (typeof res === 'object' && res !== null) return JSON.stringify(res);
      return res === null || res === undefined ? '' : String(res);
    } catch (e) {
      if (!CFG.cliCommand || !CFG.cliCommand.length) throw e;
    }
  }
  return cliExecFile(args);
};

const cliJson = async (args) => {
  if (rpcConfig) {
    try {
      const method = args[0];
      const params = formatRpcParams(method, args.slice(1));
      const res = await httpRpcCall(method, params);
      if (typeof res === 'string') {
        try { return JSON.parse(res); } catch { return res; }
      }
      return res;
    } catch (e) {
      if (!CFG.cliCommand || !CFG.cliCommand.length) throw e;
    }
  }
  return JSON.parse(await cliExecFile(args));
};

// Submit through STDIN, never argv. A block's hex is ~145,000 characters and
// Linux caps one argv entry at MAX_ARG_STRLEN (131,072), so execFile fails with
// E2BIG before bitcoin-cli even starts. That destroyed nine blocks on 2026-09-05
// and stalled the chain for three hours: the pool kept finding blocks, logged
// "submitblock threw ... spawn E2BIG", and correctly recorded nothing -- so the
// failure looked like bad luck rather than a broken submit path.
//
// bitcoin-cli -stdin takes its arguments from stdin, one per line, with no
// length limit. Kept separate from cli() so only this one call changes shape.
const cliStdin = (args) => new Promise((res, rej) => {
  const p = spawn(CFG.cliCommand[0], [...CFG.cliCommand.slice(1), '-stdin'],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', rej);
  p.on('close', (code) => code === 0 ? res(out.trim())
    : rej(new Error((err || `bitcoin-cli exited ${code}`).trim())));
  p.stdin.on('error', rej);
  p.stdin.end(args.join('\n') + '\n');
});

// Submit through direct HTTP JSON-RPC when available (immune to argv length limits),
// or fall back to STDIN via cliStdin.
const cliSubmitBlock = async (blockHex) => {
  if (rpcConfig) {
    try {
      const res = await httpRpcCall('submitblock', [blockHex]);
      return res === null || res === undefined ? '' : String(res);
    } catch (e) {
      if (!CFG.cliCommand || !CFG.cliCommand.length) throw e;
    }
  }
  return cliStdin(['submitblock', blockHex]);
};

async function getBlockHashesBatch(heights) {
  if (rpcConfig) {
    const results = new Map();
    const CHUNK_SIZE = 500;
    for (let i = 0; i < heights.length; i += CHUNK_SIZE) {
      const chunk = heights.slice(i, i + CHUNK_SIZE);
      const batch = chunk.map((h, idx) => ({
        jsonrpc: '1.0',
        id: idx,
        method: 'getblockhash',
        params: [Number(h)],
      }));
      try {
        const res = await httpRpcRequest(batch);
        if (Array.isArray(res)) {
          for (const item of res) {
            if (item && !item.error && item.result !== undefined && item.result !== null) {
              results.set(Number(chunk[item.id]), item.result);
            }
          }
        }
      } catch (e) {
        log(`batch getblockhash failed for chunk ${i}..${i + chunk.length}: ${e.message.slice(0, 80)}`);
      }
    }
    return results;
  }
  return null;
}


// ── the validator, kept warm ────────────────────────────────────────────────
// Building the RandomX VM costs ~834 ms and each hash ~21.7 ms. One long-lived
// process, one request at a time, requests queued in order.
class Validator {
  constructor(bin) {
    this.p = spawn(bin, ['--serve'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.q = [];
    // THE QUEUE WAS THE LEAK: unbounded, no timeout, no backpressure. A queued
    // check pins the whole handleSubmit frame behind it -- the job, its coinbase,
    // its payout set, two headers and their hex, about 1.2 kB a share, all of it
    // reachable. One RandomX hash is ~22 ms, so this child verifies ~46 shares/s
    // with a whole core and fewer when it does not have one; everything offered
    // above that rate was accepted into memory and never refused.
    //
    // 2000 is about 45 seconds of work at full speed: long enough to ride out a
    // template refresh or an overlapping maturity pass, far too short to reach
    // the 768 MB heap cap.
    this.maxQueue = 2000;
    this.shed = 0;              // lifetime shares refused for backlog
    this.alive = true;
    let buf = '';
    this.p.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const w = this.q.shift();
        if (w) w(line);
      }
    });
    // If the validator dies the pool cannot verify anything. Do NOT keep
    // accepting shares -- a pool that credits unverified work is worse than a
    // pool that is down.
    this.p.on('exit', (code) => {
      this.alive = false;
      log(`FATAL validator exited (${code}); refusing further shares`);
      while (this.q.length) this.q.shift()('err validator gone');
    });
    this.ready = new Promise((res) => {
      this.p.stderr.on('data', (d) => { if (d.toString().includes('ready')) res(); });
    });
  }
  // `force` exists for ONE caller: the block-confirmation check below. That call
  // is the authoritative "is this a block", it runs about once every ten minutes,
  // and its caller tests only `net.ok` -- so a shed answer there would read as
  // "not a block" and a found block would be dropped silently, with no log and no
  // retry, at exactly the moment the pool is overloaded. Never shed it.
  check(headerHex, targetHex, force = false) {
    if (!this.alive) return Promise.resolve({ ok: false, dead: true });
    // SHED, DO NOT BUFFER. A share the validator cannot reach for 45 s is a share
    // whose job is stale anyway, so queueing it helps nobody and costs memory
    // until it is finally hashed. Refusing resolves NOTHING about the share --
    // neither accepted nor rejected -- and the caller says exactly that, so an
    // honest retry can land.
    if (!force && this.q.length >= this.maxQueue) {
      this.shed++;
      return Promise.resolve({ ok: false, busy: true });
    }
    return new Promise((res) => {
      this.q.push((line) => {
        const [verdict, hash] = line.split(' ');
        res({ ok: verdict === 'ok', err: verdict === 'err', hash });
      });
      this.p.stdin.write(`${headerHex} ${targetHex}\n`);
    });
  }
}

// ── job state ───────────────────────────────────────────────────────────────
const state = {
  tpl: null,            // last getblocktemplate
  script: null,         // pool payout scriptPubKey
  netTarget: null,      // 32-byte BE
  jobs: new Map(),      // job_id -> { header base, merkle, coinbase, height, target, seen:Set }
  // Starts at the clock, not at zero: a share is stored under (job id, nonce), and
  // miners count nonces up from zero, so ids that began again at 1 after a restart
  // could meet yesterday's rows and an honest share would be ignored as a repeat.
  jobSeq: Date.now(),
  miners: new Map(),    // session id -> miner
  payout: null,         // the coinbase output set for the current template
  payoutHeld: false,    // true when that set cannot be paid out of state.tpl
                        // (see refreshTemplate): serve no jobs rather than
                        // mispay or build an invalid coinbase
  net: null,            // last good node reading, for the public API
  accepted: 0,          // this process's counters; the ledger lives in SQLite
  blocksFound: 0,
  storeDown: null,      // set to a reason if the store dies
  pqV2Active: Boolean(CFG.allowPqV2), // true once pqv2 soft fork is active on chain (or forced in config)
};

async function refreshDeploymentState() {
  if (CFG.allowPqV2) {
    state.pqV2Active = true;
    return;
  }
  let active;
  try {
    const info = await cliJson(['getdeploymentinfo']);
    active = Boolean(info?.deployments?.pqv2?.active);
  } catch {
    // The node did not say. That is not only an outage: a node that lists what
    // each user may call answers 403 until getdeploymentinfo is on the list, and
    // both of our pools ran like that, so pc1z… miners would have been refused
    // for ever. The rule starts at a fixed height, so the height of the block
    // being built answers it as well.
    active = Boolean(state.tpl) && state.tpl.height >= (CFG.pqV2Height ?? PQ_V2_ACTIVATION_HEIGHT);
  }
  if (active !== state.pqV2Active) {
    state.pqV2Active = active;
    log(`pqv2 deployment state -> ${active ? 'ACTIVE (pc1z… payouts enabled)' : 'inactive (pc1q… only)'}`);
  }
}

const shareTargetFor = (m) => scaleTarget(state.netTarget, m.diffFactor);

// ── the extranonce ──────────────────────────────────────────────────────────
// It is the ONLY thing that makes two jobs different work: 8 random bytes per
// session, then a 4-byte count of that session's jobs. It used to be 2 + 2, with
// the count wrapping at 65,536. Two sessions that drew the same 16 bits, or one
// session that asked for a job 65,536 times, were given the same header again
// under a new job id, and a share is credited once per job id. One search could
// be paid for as often as a miner cared to ask.
const SESSION_EXTRANONCE_BYTES = 8;
const JOB_COUNTER_BYTES = 4;

/** What a coinbase paying these outputs will weigh in this template's block. */
const coinbaseWeight = (t, outputs) => buildCoinbase({
  height: t.height, script: state.script, pays: outputs,
  extranonce: '00'.repeat(SESSION_EXTRANONCE_BYTES + JOB_COUNTER_BYTES),
  witnessCommitment: t.default_witness_commitment,
}).weight;

// ── senders of bad shares ───────────────────────────────────────────────────
// A share that does not hash costs the pool one or two RandomX runs (22 ms each)
// and its sender nothing. Honest miners hardly ever send one: 813 in 13.5 million.
// So an address that sends mostly bad ones is not mining here. It is told so,
// dropped, and refused for the rest of the ten minutes; one broken machine behind
// the same address as working miners is not enough to trip it.
const BAD_SHARES = 50;
const TALLY_MS = 600000;
const tally = new Map();      // ip -> { since, good, bad }

function countShare(ip, good) {
  let t = tally.get(ip);
  if (!t || Date.now() - t.since > TALLY_MS) tally.set(ip, t = { since: Date.now(), good: 0, bad: 0 });
  if (good) t.good++; else t.bad++;
}
function sendsBadShares(ip) {
  const t = tally.get(ip);
  return Boolean(t) && Date.now() - t.since <= TALLY_MS && t.bad >= BAD_SHARES && t.bad > 2 * t.good;
}
setInterval(() => {
  for (const [ip, t] of tally) if (Date.now() - t.since > TALLY_MS) tally.delete(ip);
}, TALLY_MS).unref();

function makeJob(miner) {
  // Read the template and the payout set ONCE, together. They are published as
  // a pair by refreshTemplate; taking two separate reads here would reintroduce
  // the tear that this pairing exists to prevent.
  const t = state.tpl;
  const payout = state.payout;
  if (!t) return null;
  // No payout set, or one that does not fit this template. Serving anything now
  // would quietly pay the pool every satoshi, or build an invalid coinbase. Hold
  // instead; the next successful refresh clears it.
  if (!payout || state.payoutHeld) return null;
  // Per-miner extranonce: it changes the coinbase, hence the txid, hence the
  // merkle root, hence the header. Without it every miner grinds the same work
  // and the pool pays several people for one search.
  const extranonce = miner.extranonce
    + (miner.jobCounter++).toString(16).padStart(2 * JOB_COUNTER_BYTES, '0');
  const cb = buildCoinbase({
    height: t.height,
    value: t.coinbasevalue,
    script: state.script,
    // THE PAYOUT SET. Every miner's job carries the same outputs -- only the
    // extranonce in the scriptSig differs -- so whichever miner solves it, the
    // block pays the same people the same amounts. This is what replaces a
    // wallet, a private key and a send path.
    pays: payout.outputs,
    extranonce,
    witnessCommitment: t.default_witness_commitment,
  });
  const txids = [cb.txid, ...(t.transactions || []).map((x) => Buffer.from(x.txid, 'hex').reverse())];
  const root = merkleRoot(txids);
  const header = buildHeader({
    version: t.version, prevhash: t.previousblockhash,
    merkle: root, time: t.curtime, bits: t.bits, nonce: 0,
  });
  const id = (++state.jobSeq).toString(16);
  const job = {
    id, header, coinbase: cb, height: t.height, bits: t.bits,
    prevhash: t.previousblockhash,
    txs: (t.transactions || []).map((x) => x.data),
    target: shareTargetFor(miner),
    // Pinned to THIS job rather than read from state at submit time. The two
    // agree today because jobs are cleared whenever the tip moves, but the
    // network target is what decides whether a share is a block and what one
    // block's work is worth in the PPLNS window -- both are properties of the
    // job, so read them off the job.
    netTarget: bitsToTarget(t.bits),
    value: t.coinbasevalue,
    // Pinned to the job, because the coinbase this miner is hashing pays THIS
    // set. A later template may pay a different one; the block that gets
    // submitted must be recorded as paying what it actually pays.
    payout,
    seen: new Set(),
    seenRaw: new Set(),
    miner: miner.id,
  };
  state.jobs.set(id, job);
  if (miner.jobIds) {
    miner.jobIds.push(id);
    while (miner.jobIds.length > 4) {
      state.jobs.delete(miner.jobIds.shift());
    }
  }
  // Global safety bound above the per-miner cap (4 jobs/miner), so even 1,000
  // connected miners keep their active jobs while memory stays strictly bounded.
  while (state.jobs.size > 4096) {
    const oldest = state.jobs.keys().next().value;
    state.jobs.delete(oldest);
  }
  return {
    job_id: id,
    blob: job.header.toString('hex'),
    target: job.target.toString('hex'),
    height: t.height,
    algo: 'rx/pcoin',
  };
}

const send = (sock, obj) => { try { sock.write(JSON.stringify(obj) + '\n'); } catch { /* gone */ } };

function pushJobs(reason) {
  for (const m of state.miners.values()) {
    const j = makeJob(m);
    if (j) send(m.sock, { jsonrpc: '2.0', method: 'job', params: j });
  }
  if (state.miners.size) log(`pushed new job to ${state.miners.size} miner(s) (${reason})`);
}

// ── template polling ────────────────────────────────────────────────────────
let refreshTemplateInFlight = false;
async function refreshTemplate() {
  if (refreshTemplateInFlight) return;
  refreshTemplateInFlight = true;
  try {
    let t = await cliJson(['getblocktemplate', '{"rules":["segwit"]}']);
    const changed = !state.tpl || state.tpl.previousblockhash !== t.previousblockhash;
    const netTarget = bitsToTarget(t.bits);

    // Recompute who this template would pay. Done here, once per refresh, so
    // every job built from it carries the same outputs -- and so the window is
    // as fresh as the template is.
    //
    // BUILT INTO LOCALS, PUBLISHED TOGETHER. state.tpl used to be assigned here,
    // BEFORE the await below, so for the duration of that await state.tpl was
    // the new template while state.payout still belonged to the old one. Node
    // is single-threaded but an await yields, and a miner's socket data event
    // lands in exactly that gap -- makeJob then built a coinbase paying the old
    // set out of the new template's value.
    //
    // Invisible until 2026-09-08, because coinbasevalue never changed: the chain
    // carried nothing but coinbases, so every template was worth exactly the
    // subsidy and a stale payout set still summed correctly. The first
    // fee-paying transaction (a 141-satoshi market delivery) made the two
    // templates differ, and the pool died with "coinbase pays 5000000141 but
    // only 5000000000 is available" -- taking 87 miners down with it.
    //
    // A FAILURE HERE MUST NOT PAY THE POOL EVERYTHING. If the window cannot be
    // read, the honest thing is to keep the previous payout set rather than
    // build a coinbase that quietly pays the pool address alone: an unreadable
    // ledger is not "nobody is owed anything".
    let payout = null, payoutErr = null;
    try {
      const { entries } = await store.currentWindow(netTarget.toString('hex'));
      const split = (tpl) => buildPayoutOutputs({
        value: tpl.coinbasevalue,
        feeBasisPoints: CFG.feeBasisPoints,
        entries,
        scriptOf: (addr) => addressToScript(addr, CFG.hrp),
        poolScript: state.script,
        dustLimit: BigInt(CFG.dustLimit ?? 294),
        dustLimitOf: (addr) => dustLimitForAddress(addr, BigInt(CFG.dustLimit ?? 294)),
      });
      const whole = split(t);
      // An output for every miner has to fit beside the transactions. Leaving some
      // of those out lowers the fees, so the split is made again. That can only
      // drop outputs, never add one, so the result fits.
      const fitted = fitTemplate(t, coinbaseWeight(t, whole.outputs));
      payout = fitted === t ? whole : split(fitted);
      t = fitted;
    } catch (e) {
      payoutErr = e;
    }
    // The previous set is about to be used with this template, so it has to fit too.
    if (!payout && state.payout) t = fitTemplate(t, coinbaseWeight(t, state.payout.outputs));
    if (changed && t.trimmed) {
      log(`height ${t.height}: the block is full; left out ${t.trimmed} transaction(s) to make room for the payouts`);
    }

    // Publish. No await between these three, so no job can ever see a template
    // and a payout set that were built for different blocks.
    const wasHeld = state.payoutHeld;
    state.tpl = t;
    state.netTarget = netTarget;
    if (payout) {
      state.payout = payout;
      state.payoutHeld = false;
      // NOTE: buildPayoutOutputs already returns windowWeight for the LIVE set
      // -- the miners actually being paid, after dust exclusion. Overwriting it
      // with the full window would store a divisor that does not reproduce the
      // amounts, and every reconciliation afterwards would disagree with a
      // ledger that was in fact correct.
      for (const d of payout.dropped) {
        log(`payout: ${d.miner.slice(0, 14)}… would get ${d.wouldHave} sat, under the dust limit — `
          + 'left in the window to accumulate, not lost');
      }
    } else if (!state.payout) {
      // There is no previous set to keep: the pool has just started. Without one
      // the coinbase would pay the pool the whole block, so no work goes out.
      state.payoutHeld = true;
      log(`payout set NOT built (${payoutErr.message.slice(0, 120)}) — HOLDING jobs until the window can be read`);
    } else {
      log(`payout set NOT rebuilt (${payoutErr.message.slice(0, 120)}); keeping the previous one`);
      // Keeping it is only honest while it still FITS. The previous set was
      // sized against a different template; if that template was worth more,
      // its outputs cannot be paid out of this one and every coinbase built
      // from the pair is invalid. Hold jobs rather than mispay or crash.
      const owed = state.payout.outputs.reduce((a, o) => a + BigInt(o.value), 0n);
      if (owed > BigInt(t.coinbasevalue)) {
        state.payoutHeld = true;
        log(`the kept payout set pays ${owed} but this template allows only ${t.coinbasevalue} — `
          + 'HOLDING jobs until the window can be read again');
      }
    }

    // Retune miners on a TIMER as well as on submit.
    //
    // retune() was only ever reached from handleSubmit, so it could only help a
    // miner that had already managed a share. A miner too slow for that was
    // never reconsidered -- the one case where the difficulty is most obviously
    // wrong was the one case the controller could not see.
    for (const m of state.miners.values()) retune(m);

    if (changed) {
      log(`tip -> height ${t.height - 1}, next ${t.height}, bits ${t.bits}`);
      await refreshDeploymentState();
      state.jobs.clear();          // work on a stale tip is wasted
      pushJobs('new tip');
    } else if (wasHeld && !state.payoutHeld) {
      // Whoever connected during the hold was given no work, and the next tip may
      // be a long way off.
      pushJobs('payout window readable again');
    }
  } catch (e) {
    // An unreadable node is UNKNOWN, not "no new work". Keep serving the last
    // job rather than inventing one; miners keep hashing on work that was valid.
    log(`template refresh failed: ${e.message.slice(0, 120)}`);
  } finally {
    refreshTemplateInFlight = false;
  }
}

// ── vardiff ─────────────────────────────────────────────────────────────────
// Every share costs the pool 21.7 ms of CPU, so share rate is a real budget,
// not a comfort setting. Hold each miner near one share per SHARE_INTERVAL.
function retune(m) {
  const now = Date.now();
  const elapsed = (now - m.windowStart) / 1000;
  if (elapsed < CFG.vardiff.retuneSeconds) return;
  const rate = m.windowShares / elapsed;                 // shares/sec
  const want = 1 / CFG.vardiff.targetSeconds;

  // ZERO SHARES IS THE LOUDEST SIGNAL THERE IS, AND IT USED TO BE IGNORED.
  //
  // `rate > 0` skipped a miner that had submitted NOTHING -- and retune() only
  // ran from handleSubmit, so a miner too slow to produce its first share never
  // had its difficulty reconsidered at all. It sat at startFactor forever.
  //
  // That is not a corner case, it is the miner this pool exists for: a phone at
  // 10% is a few H/s, and at startFactor 1000 against current difficulty its
  // first share would take HOURS. Four phones sat logged in, hashing, earning
  // nothing, with no error anywhere -- the exact silent failure the whole
  // vardiff section is supposed to prevent.
  //
  // So an empty window eases by the maximum step. rate is unknown, not zero;
  // what is known is that it is below target, and which way to move.
  // ZERO ACCEPTED IS NOT ZERO OFFERED. If the miner sent work and none of it came
  // back accepted, the difficulty is not too hard -- the pool could not verify or
  // record it (backlog, a shed share, a store that timed out), or the miner is
  // sending work that does not hash. Easing is the one move that must not happen
  // then, because it multiplies the load that caused it. Hold, and let the next
  // window decide. A genuinely-too-slow miner still offers nothing, still falls
  // through to the 4x ease below, and that case is untouched.
  if (rate === 0 && m.windowOffered > 0) {
    m.windowStart = now; m.windowShares = 0; m.windowOffered = 0;
    return;
  }
  if (rate === 0) {
    const chainCap = state.netTarget ? maxFactorForWeight(state.netTarget) : CFG.vardiff.maxFactor;
    const next = Math.min(CFG.vardiff.maxFactor, chainCap, m.diffFactor * 4);
    if (next !== m.diffFactor) {
      log(`vardiff ${m.login.slice(0, 12)}… ${m.diffFactor} -> ${next} (no shares in ${Math.round(elapsed)}s)`);
      m.diffFactor = next;
      const j = makeJob(m);
      if (j) send(m.sock, { jsonrpc: '2.0', method: 'job', params: j });
    }
    m.windowStart = now; m.windowShares = 0; m.windowOffered = 0;
    return;
  }

  if (rate > 0) {
    // The direction is load-bearing and got shipped inverted; it now lives in
    // block.mjs next to scaleTarget, which is the other half of the same trap,
    // and storetest.mjs holds it there.
    // The ceiling comes from the CHAIN, not the config: a factor beyond this
    // makes every hash a share worth ~nothing, which costs the pool 21.7 ms
    // each to validate. config maxFactor is only an additional operator bound.
    const chainCap = state.netTarget ? maxFactorForWeight(state.netTarget) : CFG.vardiff.maxFactor;
    const next = nextDiffFactor(m.diffFactor, rate, CFG.vardiff.targetSeconds,
                                CFG.vardiff.minFactor,
                                Math.min(CFG.vardiff.maxFactor, chainCap));
    if (next !== m.diffFactor) {
      log(`vardiff ${m.login.slice(0, 12)}… ${m.diffFactor} -> ${next} (${rate.toFixed(3)}/s, want ${want.toFixed(3)}/s)`);
      m.diffFactor = next;
      // PUSH THE NEW DIFFICULTY IMMEDIATELY.
      //
      // Jobs were only rebuilt on a new tip, so a vardiff change did nothing
      // for up to ten minutes while retune kept measuring the OLD difficulty
      // and "correcting" again every 60 s. That feedback loop is what actually
      // drove the runaway -- the controller was reacting to a rate its own
      // previous change had not yet been allowed to affect.
      const j = makeJob(m);
      if (j) send(m.sock, { jsonrpc: '2.0', method: 'job', params: j });
    }
  }
  m.windowStart = now; m.windowShares = 0; m.windowOffered = 0;
}

// ── share handling ──────────────────────────────────────────────────────────
async function handleSubmit(m, params, id) {
  const job = state.jobs.get(params.job_id);
  if (!job) return { error: { code: -1, message: 'job not found or stale' } };
  if (job.miner !== m.id) return { error: { code: -1, message: 'job belongs to another session' } };

  const nonceHex = String(params.nonce || '');
  if (!/^[0-9a-fA-F]{8}$/.test(nonceHex)) return { error: { code: -1, message: 'nonce must be 8 hex chars' } };
  const nonce = nonceHex.toLowerCase();
  // Fast path: exact string replay (case-normalized) costs zero RandomX hashes.
  if (job.seenRaw.has(nonce)) return { error: { code: -1, message: 'duplicate share' } };

  // THE NONCE HEX MEANS TWO DIFFERENT THINGS DEPENDING ON WHO IS MINING.
  //
  //   standard  xmrig and every Monero-lineage miner send the RAW BYTES exactly
  //             as they sit at offset 76.            nonce 83 -> "53000000"
  //   legacy    PCoin's own node miner sends strprintf("%08x", nonce), i.e. the
  //             uint32 as big-endian TEXT            nonce 83 -> "00000053"
  //             (src/node/poolclient.cpp:316) -- the same four bytes reversed.
  //
  // Both forms place four bytes into header[76..80]. Deduplication MUST key on
  // those canonical 4 header bytes (`cand.hex`), NOT only the submitted string:
  // otherwise a patched miner submits "53000000" and "00000053" for the same
  // solved header and gets credited twice for one search.
  const nonceBytes  = Buffer.from(nonce, 'hex');
  const legacyBytes = Buffer.from(nonceBytes).reverse();
  const standardFirst = m.nonceOrder !== 'legacy';
  const rawOrders = standardFirst
    ? [{ name: 'standard', bytes: nonceBytes }, { name: 'legacy', bytes: legacyBytes }]
    : [{ name: 'legacy', bytes: legacyBytes }, { name: 'standard', bytes: nonceBytes }];
  // A palindromic nonce is identical either way -- do not pay for it twice.
  if (legacyBytes.equals(nonceBytes)) rawOrders.length = 1;

  let anyCanonicalSeen = false;
  const orders = [];
  for (const cand of rawOrders) {
    const hex = cand.bytes.toString('hex');
    if (job.seen.has(hex)) {
      anyCanonicalSeen = true;
    } else {
      orders.push({ ...cand, hex });
    }
  }
  if (!orders.length) return { error: { code: -1, message: 'duplicate share' } };

  // OFFERED, not accepted. vardiff reads m.windowShares, which is incremented
  // only after the validator AND the store have both said yes.
  m.windowOffered++;

  // NEVER trust a hash the miner sends. Recompute.
  let header = null;
  let r = null;
  let order = null;
  let canonicalNonce = null;
  for (const cand of orders) {
    const h = Buffer.from(job.header);
    cand.bytes.copy(h, 76);
    r = await validator.check(h.toString('hex'), job.target.toString('hex'));
    if (r.dead) return { error: { code: -1, message: 'pool validator unavailable' } };
    // Deliberately does not touch m.rejected -- that counter is the miner's
    // honesty record and this is the pool's fault, not theirs.
    if (r.busy) return { error: { code: -1, message: 'pool is behind; retry this share' } };
    if (r.err) return { error: { code: -1, message: 'malformed share' } };
    if (r.ok) { header = h; order = cand.name; canonicalNonce = cand.hex; break; }
  }
  if (!header) {
    countShare(m.ip, false);
    if (sendsBadShares(m.ip)) {
      log(`dropping ${m.ip}: over ${BAD_SHARES} bad shares, more than twice its good ones`);
      return { drop: true, error: { code: -1, message: 'too many invalid shares from your address; '
        + 'check that the miner uses the PCoin algorithm, then try again in 10 minutes' } };
    }
    if (anyCanonicalSeen) return { error: { code: -1, message: 'duplicate share' } };
    m.rejected++;
    return { error: { code: -1, message: 'share above target' } };
  }
  countShare(m.ip, true);
  if (job.seen.has(canonicalNonce)) return { error: { code: -1, message: 'duplicate share' } };
  job.seen.add(canonicalNonce);
  job.seenRaw.add(nonce);

  if (order && m.nonceOrder !== order) {
    m.nonceOrder = order;
    if (order === 'legacy') {
      log(`${m.login} sends the LEGACY nonce byte order; it still works, and the fallback stays until nobody does`);
    }
  }

  // RECORD BEFORE ACKNOWLEDGING. A share the pool cannot store is a share the
  // pool will not pay, and answering "OK" for it is the exact shape of the bug
  // this project has already paid for three times: an unwritable store is
  // UNKNOWN, and unknown must never become a definite yes.
  //
  // Stored under `canonicalNonce` (header[76..80] hex) so UNIQUE(job_id, nonce)
  // enforces one credit per solved header even across byte-order aliases.
  let stored;
  try {
    stored = await store.recordShare({
      at: Date.now(), miner: m.login, session: m.id, jobId: job.id,
      nonce: canonicalNonce, height: job.height, targetHex: job.target.toString('hex'),
    });
  } catch (e) {
    job.seen.delete(canonicalNonce);
    job.seenRaw.delete(nonce);
    log(`SHARE NOT RECORDED for ${m.login}: ${e.message.slice(0, 140)}`);
    return { error: { code: -1, message: 'pool could not record the share; retry' } };
  }
  if (stored.fresh) { m.accepted++; m.windowShares++; state.accepted++; }

  // Does it also clear the NETWORK target? Then it is a block.
  //
  // THE VALIDATOR ALREADY RETURNED THIS HEADER'S HASH. The share check above
  // sent these exact 80 bytes and got `r.hash` back; the RandomX key is fixed on
  // every PCoin network and the validator holds one long-lived VM, so a second
  // call is bit-identical by construction. Sending it anyway cost a full second
  // RandomX hash on EVERY accepted share -- measured at ~2.2 hashes per share
  // where one is needed, about 45% of the validator's CPU, and since the
  // validator is single-threaded it also halved the pool's share-throughput
  // ceiling on a two-core box.
  //
  // The comparison below is EXACTLY the validator's own hash_le_target().
  // print_hash_be emits hash[31]..hash[0]; hash_le_target walks i=31..0 pairing
  // hash[i] with target_be[31-i]. Those are the same byte pairs in the same
  // order, so a lexicographic compare of the printed hash against the big-endian
  // target is the identical predicate -- including "exactly equal is a valid
  // solution", which is why this is `<= 0` and not `< 0`.
  //
  // It is used ONLY AS A FILTER. Anything that might be a block is still
  // confirmed by the validator before submitblock, so the authoritative answer
  // is unchanged and an error in the reasoning above costs CPU, never a block.
  // A block arrives roughly every ten minutes; a share arrives twelve times a
  // second. An unreadable hash falls through to the validator rather than being
  // assumed either way.
  const hashHex = (typeof r.hash === 'string' && /^[0-9a-f]{64}$/.test(r.hash)) ? r.hash : null;
  const mightBeBlock = hashHex
    ? Buffer.from(hashHex, 'hex').compare(job.netTarget) <= 0
    : true;
  const net = mightBeBlock
    ? await validator.check(header.toString('hex'), job.netTarget.toString('hex'), true)
    : { ok: false };
  if (net.ok) {
    const blockHex = serializeBlock(header, job.coinbase.witness, job.txs);
    const blockId = Buffer.from(sha256d(header)).reverse().toString('hex');
    log(`BLOCK CANDIDATE at height ${job.height} by ${m.login} -- ${blockId}`);
    let res;
    try {
      res = await cliSubmitBlock(blockHex);
    } catch (e) {
      // No answer: we do NOT know whether the node took the block. The chain does.
      // Nothing else would ever look -- the maturity pass only checks blocks that
      // are already in the ledger.
      log(`no answer to submitblock for ${blockId}; asking the chain`);
      if (await isOnChain(job.height, blockId)) res = '';
      else log(`submitblock threw (outcome UNKNOWN, computing no payouts): ${e.message.slice(0, 160)}`);
    }
    // "duplicate" is the node saying it has this very block and it is valid: our own
    // first attempt, whose answer was lost before the second one was sent.
    if (res === '' || res === 'duplicate') {
      log(`BLOCK ACCEPTED ${blockId}`);
      state.blocksFound++;
      await store.markShareIsBlock(stored.id).catch(() => {});
      await recordBlock(job, blockId, m, stored.id);
    } else if (res === 'inconclusive') {
      // A valid block, but another one reached the node first at this height.
      log(`block ${blockId} LOST THE RACE at height ${job.height}: another block got there first`);
    } else if (res !== undefined) {
      // Rejected by the node: no coins exist, so there is nothing to pay and
      // nothing is written. The share itself stays -- the work was real.
      log(`block REJECTED by node: ${res}`);
    }
    await refreshTemplate();
  }

  retune(m);
  return { result: { status: 'OK' } };
}

/** Did this block make it into the chain? Asked a few times: the node may be busy. */
async function isOnChain(height, blockId) {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    try { if (await cli(['getblockhash', String(height)]) === blockId) return true; } catch { /* ask again */ }
  }
  return false;
}

/**
 * A block landed. Work out what it owes, write it down, print it.
 *
 * Nothing here sends anything. The point of step 3 is that this arithmetic runs
 * against real shares for a week and gets checked by hand before it is wired to
 * a wallet.
 */
async function recordBlock(job, blockId, m, shareId) {
  const payout = job.payout;
  try {
    const coinbaseTxid = Buffer.from(job.coinbase.txid).reverse().toString('hex');
    const p = await store.recordBlockPaidByCoinbase({
      hash: blockId, height: job.height, value: job.value, finder: m.login,
      shareId, at: Date.now(), coinbaseTxid,
      outputs: payout ? payout.outputs : [],
      fee: payout ? payout.fee : 0n,
      windowWeight: payout ? payout.windowWeight : 0n,
    });
    log(`── height ${p.height} PAID BY ITS OWN COINBASE ──────────────`);
    log(`   reward ${pcn(p.value)} PCN   fee ${CFG.feeBasisPoints / 100}% = ${pcn(p.fee)}`);
    if (payout) {
      const W = payout.windowWeight || 1n;
      for (const o of payout.outputs) {
        const who = o.miner ? o.miner : '(pool fee + rounding)';
        const pct = o.miner ? ` (${(Number(o.weight * 10000n / W) / 100).toFixed(2)}%)` : '';
        log(`   ${who.padEnd(46)} ${pcn(o.value).padStart(16)} PCN${pct}`);
      }
    }
    log(`   coinbase ${coinbaseTxid}`);
    log(`   spendable by everyone after ${CFG.pplns.maturity} confirmations. Nothing to send.`);
  } catch (e) {
    // The block is on the chain and has already paid, whatever this says. A
    // failure here is a BOOKKEEPING failure, not a payment one -- which is the
    // point of paying from the coinbase, and worth saying so nobody goes
    // looking for a stuck payment that never existed.
    log(`LEDGER WRITE FAILED for height ${job.height}: ${e.message.slice(0, 200)}`);
    log('   the block itself already paid; this is a bookkeeping gap, not a missing payment');
  }
}

/**
 * Network numbers for the public API, refreshed on a slow timer.
 *
 * Kept SEPARATE from the template poll because a failure here must not affect
 * mining, and because an unreadable node has to leave the previous reading in
 * place with its timestamp rather than replace it with zeros. A directory
 * showing "0 H/s" reads as a dead pool.
 */
let networkStatsInFlight = false;
async function refreshNetworkStats() {
  if (networkStatsInFlight) return;
  networkStatsInFlight = true;
  try {
    const [info, hps] = await Promise.all([
      cliJson(['getblockchaininfo']),
      cli(['getnetworkhashps']).then(Number).catch(() => null),
    ]);
    let peers = null;
    try { peers = Number(await cli(['getconnectioncount'])); } catch { /* leave unknown */ }
    state.net = {
      chain: info.chain,
      blockHeight: info.blocks,
      networkDifficulty: info.difficulty,
      networkHashrate: hps,
      lastNetworkBlockTime: info.mediantime ? info.time * 1000 || null : null,
      connectedPeers: peers,
      readAt: Date.now(),
      readable: true,
    };
  } catch (e) {
    if (state.net) state.net.readable = false;   // keep the last good reading, flagged
    log(`network stats unreadable (${e.message.slice(0, 80)}) — serving the last known values`);
  } finally {
    networkStatsInFlight = false;
  }
}

/** Everything the public API reports. Measured, never invented. */
async function apiSnapshot() {
  const n = state.net || {};
  let poolHashrate = null, sharesPerSecond = null, totalBlocks = null,
    totalPaid = null, lastPoolBlockTime = null;
  try {
    // Pool hashrate straight from the ledger: share weight IS expected hashes,
    // so summing a window and dividing by its length is a direct measurement
    // rather than a model.
    const WINDOW_S = 600;
    const since = Date.now() - WINDOW_S * 1000;
    const rows = await store.shareSummary(since);
    const work = rows.reduce((a, r) => a + r.weight, 0n);
    const count = rows.reduce((a, r) => a + r.shares, 0);
    poolHashrate = Number(work) / WINDOW_S;
    sharesPerSecond = count / WINDOW_S;
    const st = await store.stats();
    totalBlocks = st.pending + st.mature;
    totalPaid = Number(st.computed) / 1e8;
    const [last] = await store.sql("SELECT IFNULL(MAX(found_at),0) FROM blocks WHERE state != 'orphaned';");
    lastPoolBlockTime = Number(last) || null;
  } catch (e) {
    log(`api snapshot: ledger unreadable (${e.message.slice(0, 80)})`);
  }
  return {
    connectedMiners: state.miners.size,
    poolHashrate, sharesPerSecond, totalBlocks, totalPaid, lastPoolBlockTime,
    chain: n.chain ?? null,
    blockHeight: n.blockHeight ?? null,
    networkDifficulty: n.networkDifficulty ?? null,
    networkHashrate: n.networkHashrate ?? null,
    lastNetworkBlockTime: n.lastNetworkBlockTime ?? null,
    connectedPeers: n.connectedPeers ?? null,
    nodeReadAt: n.readAt ?? null,
    nodeReadable: n.readable ?? false,
    open: CFG.allowlist.length === 0,
    closedNote: CFG.closedMessage || null,
  };
}

/**
 * Maturity and orphans. A found block's coinbase cannot be spent for 100
 * blocks, so its payouts sit as PENDING for ~17 hours. Miners must be able to
 * see that wait, or they report it as a bug — and they are right to.
 */
let maturityInFlight = false;
async function evaluateMaturity() {
  if (maturityInFlight) return;
  maturityInFlight = true;
  try {
    let tip = null;
    try { tip = (await cliJson(['getblockchaininfo'])).blocks; }
    catch (e) { log(`maturity: tip unreadable (${e.message.slice(0, 80)}) — resolving nothing`); }
    const hashAt = async (h) => { try { return await cli(['getblockhash', String(h)]); } catch { return null; } };
    hashAt.batch = getBlockHashesBatch;
    try {
      const r = await store.evaluateBlocks(tip, hashAt);
      if (r.skipped) return;
      for (const b of r.matured) log(`block ${b.height} MATURED — its payouts are now payable (still unsent)`);
      for (const b of r.orphaned) {
        log(`block ${b.height} ORPHANED${b.wasMature ? ' AFTER MATURING' : ''} — its payouts are void`);
      }
      for (const b of r.dematured) {
        log(`block ${b.height} fell back to PENDING at ${b.confirmations} confirmations (a reorg buried it less deeply)`);
      }
      for (const a of r.alarms) log(`*** ALARM *** block ${a.height} ${a.message}. Ledger NOT changed — decide by hand.`);
    } catch (e) {
      log(`maturity pass failed: ${e.message.slice(0, 140)}`);
    }
  } finally {
    maturityInFlight = false;
  }
}

// ── server ──────────────────────────────────────────────────────────────────
const validator = new Validator(CFG.validator);

// If the store dies the pool can still validate shares — and must not accept
// them. Same rule as the validator: a pool that credits work it cannot record
// is worse than a pool that is down, because the miner is told it was paid for.
const store = new Store({
  path: CFG.db, sqlite3: CFG.sqlite3, feeBasisPoints: CFG.feeBasisPoints,
  windowMultiplier: CFG.pplns.windowMultiplier, maturity: CFG.pplns.maturity,
  log,
  onFatal: (e) => {
    state.storeDown = e.message;
    log(`FATAL store gone (${e.message}); refusing further shares`);
  },
});

const MAX_LINE_BYTES = 4096;
const MAX_QUEUED_LINES = 32;
const LOGIN_TIMEOUT_MS = 30000;
const MAX_CONNS_PER_IP = CFG.maxConnsPerIp || 64;
const connsByIp = new Map();

const server = net.createServer((sock) => {
  const ip = sock.remoteAddress || 'unknown';
  const curConns = connsByIp.get(ip) || 0;
  if (curConns >= MAX_CONNS_PER_IP || sendsBadShares(ip)) {
    sock.destroy();
    return;
  }
  connsByIp.set(ip, curConns + 1);

  sock.setEncoding('utf8');
  sock.setKeepAlive(true, 60000);
  let buf = '';
  let miner = null;
  let closed = false;
  const lineQueue = [];
  let draining = false;

  // Drop idle unauthenticated sockets (port scanners, half-open TCP floods)
  // without ever disconnecting a logged-in slow miner between shares.
  let loginTimer = setTimeout(() => {
    if (!miner && !closed) sock.destroy();
  }, LOGIN_TIMEOUT_MS);

  async function processLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { send(sock, { id: null, error: { code: -1, message: 'bad json' } }); return; }
    // `null` parses fine and then `msg.method` throws, so guard non-objects.
    if (msg === null || typeof msg !== 'object') { send(sock, { id: null, error: { code: -1, message: 'bad json' } }); return; }

    if (msg.method === 'login') {
      if (miner) {
        send(sock, { id: msg.id ?? null, error: { code: -1, message: 'already logged in' } });
        return;
      }
      // Most mining programs can add a name for the rig, "<address>.<worker>". No
      // address has a dot in it, so the address is what stands before the first.
      const login = String(msg.params?.login || '').trim().split('.', 1)[0];
      // FLEET-ONLY IS ENFORCED, NOT INTENDED. A stranger who finds the port
      // gets told plainly rather than silently accruing a balance nobody
      // planned to pay. The same switch closes the pool to NEW miners when
      // our share of the network is too high (doc/DECENTRALIZATION.md,
      // contrib/pool/pcoin-pool-close-new): then `closedMessage` says why and
      // where to go instead, because "not open yet" would be a lie.
      if (CFG.allowlist.length && !CFG.allowlist.includes(login)) {
        log(`rejected login from ${sock.remoteAddress}: ${login.slice(0, 24)}… not on the allowlist`);
        send(sock, { id: msg.id, error: { code: -1, message: CFG.closedMessage || 'this pool is not open yet' } });
        sock.end();
        return;
      }
      // The checksum is checked HERE, at the door, and not inside
      // addressToScript: that function is also the payout path, and an
      // address already in the PPLNS window must not be able to freeze
      // payouts by throwing there. See assertBech32Checksum in block.mjs --
      // a typo'd login had already been paid 712 PCN it could never spend.
      // addressToScript goes FIRST so a wrong network or a taproot pc1p
      // address is refused with its real reason; checked first, the
      // bech32 constant would reject a pc1p as "a typo", which it is not.
      try {
        const script = addressToScript(login, CFG.hrp);
        assertBech32Checksum(login);
        if (isPqV2Script(script) && !state.pqV2Active) {
          throw new Error('quantum-resistant pc1z… addresses are not active on this network yet; use pc1q… until activation');
        }
      }
      catch (e) { send(sock, { id: msg.id, error: { code: -1, message: `bad payout address: ${e.message}` } }); sock.end(); return; }

      if (loginTimer) { clearTimeout(loginTimer); loginTimer = null; }
      miner = {
        id: randomBytes(8).toString('hex'),
        login, sock, ip,
        extranonce: randomBytes(SESSION_EXTRANONCE_BYTES).toString('hex'),
        jobCounter: 0,
        jobIds: [],
        diffFactor: CFG.vardiff.startFactor,
        accepted: 0, rejected: 0,
        windowStart: Date.now(), windowShares: 0, windowOffered: 0,
      };
      state.miners.set(miner.id, miner);
      log(`login ${login} from ${sock.remoteAddress} (session ${miner.id})`);
      send(sock, { id: msg.id, result: { id: miner.id, job: makeJob(miner), status: 'OK' } });

    } else if (msg.method === 'submit') {
      if (!miner) { send(sock, { id: msg.id, error: { code: -1, message: 'not logged in' } }); return; }
      if (state.storeDown) {
        send(sock, { id: msg.id, error: { code: -1, message: 'pool ledger unavailable; not accepting shares' } });
        return;
      }
      const { drop, ...out } = await handleSubmit(miner, msg.params || {}, msg.id);
      send(sock, { id: msg.id, ...out });
      if (drop) sock.destroySoon();          // once the answer has gone out

    } else if (msg.method === 'getjob') {
      if (!miner) { send(sock, { id: msg.id, error: { code: -1, message: 'not logged in' } }); return; }
      send(sock, { id: msg.id, result: makeJob(miner) });

    } else if (msg.method === 'keepalived') {
      send(sock, { id: msg.id, result: { status: 'KEEPALIVED' } });

    } else {
      send(sock, { id: msg.id ?? null, error: { code: -1, message: `unknown method ${msg.method}` } });
    }
  }

  async function drainQueue() {
    if (draining) return;
    draining = true;
    try {
      while (lineQueue.length > 0 && !closed) {
        const line = lineQueue.shift();
        if (lineQueue.length < MAX_QUEUED_LINES / 2 && sock.isPaused()) sock.resume();
        await processLine(line);
      }
    } catch (e) {
      log(`stratum socket error from ${ip}: ${e.message?.slice(0, 120)}`);
      sock.destroy();
    } finally {
      draining = false;
      if (!closed && sock.isPaused() && lineQueue.length < MAX_QUEUED_LINES) sock.resume();
    }
  }

  sock.on('data', (d) => {
    if (closed) return;
    buf += d;
    if (buf.length > MAX_LINE_BYTES && buf.indexOf('\n') < 0) {
      log(`dropping ${ip}: line exceeded ${MAX_LINE_BYTES} bytes`);
      sock.destroy();
      return;
    }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const rawLine = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (rawLine.length > MAX_LINE_BYTES) {
        log(`dropping ${ip}: line exceeded ${MAX_LINE_BYTES} bytes`);
        sock.destroy();
        return;
      }
      const line = rawLine.trim();
      if (!line) continue;
      lineQueue.push(line);
      if (lineQueue.length >= MAX_QUEUED_LINES && !sock.isPaused()) sock.pause();
    }
    if (buf.length > MAX_LINE_BYTES) {
      log(`dropping ${ip}: buffer exceeded ${MAX_LINE_BYTES} bytes`);
      sock.destroy();
      return;
    }
    drainQueue();
  });

  const bye = () => {
    if (closed) return;
    closed = true;
    if (loginTimer) { clearTimeout(loginTimer); loginTimer = null; }
    lineQueue.length = 0;
    const rem = (connsByIp.get(ip) || 1) - 1;
    if (rem <= 0) connsByIp.delete(ip);
    else connsByIp.set(ip, rem);
    if (miner) {
      log(`bye ${miner.login} (accepted ${miner.accepted}, rejected ${miner.rejected})`);
      if (miner.jobIds) {
        for (const jid of miner.jobIds) state.jobs.delete(jid);
      }
      state.miners.delete(miner.id);
      miner = null;
    }
  };
  sock.on('close', bye);
  sock.on('error', bye);
});

// ── start ───────────────────────────────────────────────────────────────────
(async () => {
  await validator.ready;
  log('validator warm');
  await store.open();
  // The pool's own address pays the fee on every block, so a typo here burns
  // the fee for ever. Fail at startup instead -- a pool that will not start is
  // noticed within a minute; one quietly paying a dead script is not.
  assertBech32Checksum(CFG.poolAddress);
  state.script = addressToScript(CFG.poolAddress, CFG.hrp);
  log(`pool pays ${CFG.poolAddress}, fee ${CFG.feeBasisPoints / 100}% off the block reward`);
  log(`PPLNS window N = ${CFG.pplns.windowMultiplier}x one block's work; maturity ${CFG.pplns.maturity} blocks`);
  log('PAYOUTS ARE MADE BY THE COINBASE: each block pays its miners directly.');
  log('This pool holds no wallet, no private key, and has no send path.');
  log(`allowlist: ${CFG.allowlist.length ? CFG.allowlist.length + ' address(es)' : 'OPEN -- anyone may mine'}`);
  await refreshTemplate();
  if (!state.tpl) { log('FATAL no template at startup'); process.exit(1); }
  // After the first template, because its height is what answers when the node will not.
  if (isPqV2Script(state.script) && !state.pqV2Active) {
    log('FATAL poolAddress is witness v2 (pc1z…) before pqv2 activation; refusing to start');
    process.exit(1);
  }
  setInterval(refreshTemplate, CFG.templatePollMs);
  // Until the payout window has been read there is no work to give out. A closed
  // port sends miners to the other pool; an open one would keep them here idle.
  while (!state.payout) await new Promise((r) => setTimeout(r, 1000));

  // OPEN THE STRATUM PORT AS SOON AS WE CAN SERVE, which is now: a template and
  // its payouts are in hand and that is everything a miner needs.
  // evaluateMaturity() below is payout bookkeeping and makes ~2,500 sequential
  // RPC calls -- running it first turned a five-second restart into a MEASURED 94-second outage, during
  // which every miner was refused connection. The pool restarts on every crash,
  // and it has crashed four times in nine days, so this is not a rare path.
  server.listen(CFG.port, CFG.bind, () => log(`listening on ${CFG.bind}:${CFG.port}`));

  setInterval(evaluateMaturity, CFG.maturityPollMs || 60000);
  await evaluateMaturity();
  await refreshNetworkStats();
  setInterval(refreshNetworkStats, CFG.networkStatsPollMs || 30000);

  // The public API. Bound to loopback on purpose: Caddy terminates TLS and
  // proxies in, so this process never parses bytes off the open internet.
  // apiSnapshot() is recomputed on EVERY public API request -- by the pool
  // dashboard, by miners, by monitoring -- and it is not free. The hashrate
  // window is 600 s, so serving a snapshot a few seconds old changes nothing
  // anyone can observe, while collapsing a steady request rate into one
  // query per interval.
  //
  // In-flight requests share one promise rather than each starting their own
  // query: without that, a burst on a cold cache stampedes and the cache makes
  // things worse under exactly the load it exists to absorb. A failed snapshot
  // is never cached -- an error must not be served for the next 5 seconds.
  let snapValue = null, snapAt = 0, snapInFlight = null;
  const SNAP_TTL_MS = CFG.apiCacheMs || 5000;
  async function cachedSnapshot() {
    if (snapValue && Date.now() - snapAt < SNAP_TTL_MS) return snapValue;
    if (snapInFlight) return snapInFlight;
    snapInFlight = apiSnapshot()
      .then((s) => { snapValue = s; snapAt = Date.now(); snapInFlight = null; return s; })
      .catch((e) => { snapInFlight = null; throw e; });
    return snapInFlight;
  }

  if (CFG.apiPort) {
    const api = createApi({ cfg: CFG, snapshot: cachedSnapshot, log });
    api.on('error', (e) => log(`api server error: ${e.message}`));
    api.listen(CFG.apiPort, CFG.apiBind || '127.0.0.1',
      () => log(`api on ${CFG.apiBind || '127.0.0.1'}:${CFG.apiPort} (/api/pools)`));
  }
})();

// Status on demand, for the operator and for tests.
process.on('SIGUSR2', async () => {
  // Snapshot BEFORE awaiting the store. Under the exact backlog these numbers
  // exist to expose, store.stats() can take its full 15 s timeout, and a queue
  // depth read after that is not the depth that mattered.
  const mu = process.memoryUsage();
  const q = `miners=${state.miners.size} vq=${validator.q.length} `
    + `shed=${validator.shed} `
    + `rss=${Math.round(mu.rss / 1048576)}MB heap=${Math.round(mu.heapUsed / 1048576)}MB`;
  const s = await store.stats().catch(() => null);
  if (!s) { log(`${q} store=UNREADABLE`); return; }
  log(`${q} shares=${s.shares} blocks=${s.blocks} `
    + `(pending ${s.pending}, mature ${s.mature}, orphaned ${s.orphaned}) computed=${pcn(s.computed)} PCN, sent 0`);
});
