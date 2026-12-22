// node contrib/ops-dashboard/bad-request-test.mjs
//
// One malformed request must not stop the dashboard. Runs the REAL server.mjs from
// a temporary directory with a throwaway config; it reaches nothing outside it.
// OPS_SERVER=<file> runs the same checks on another copy.
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const ok = (name, good, note = '') => { console.log(`  ${good ? 'ok  ' : 'FAIL'} ${name}${good ? '' : ` ${note}`}`); if (!good) failed++; };

async function one(name, request, want) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-test-'));
  const port = 20000 + Math.floor(Math.random() * 40000);
  let src = readFileSync(process.env.OPS_SERVER || join(HERE, 'server.mjs'), 'utf8');
  for (const [a, b] of [["'/opt/pcoin-ops/config.json'", JSON.stringify(join(dir, 'config.json'))],
    ["'/opt/pcoin-ops/state.json'", JSON.stringify(join(dir, 'state.json'))], ['const PORT   = 8787;', `const PORT   = ${port};`]]) {
    if (src.split(a).length !== 2) throw new Error(`expected ${a} exactly once`);
    src = src.replace(a, b);
  }
  writeFileSync(join(dir, 'server.mjs'), src);
  for (const f of ['clientip.mjs', 'totp.mjs']) copyFileSync(join(HERE, f), join(dir, f));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ user: 'x', salt: 'x', hash: '00', scrypt: { N: 1024, r: 8, p: 1 },
    sessionSecret: 'test-only', readToken: 'r'.repeat(40), totpSecret: 'JBSWY3DPEHPK3PXP' }));
  const child = spawn(process.execPath, [join(dir, 'server.mjs')], { cwd: dir });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 100 && !/pcoin-ops on/.test(log) && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
  const raw = (text) => new Promise((done) => {
    let out = ''; const c = connect(port, '127.0.0.1', () => c.write(Buffer.from(text, 'latin1')));   // header bytes are Latin-1 to Node
    c.on('data', (d) => { out += d; }).on('error', () => done(out)).on('close', () => done(out)); c.setTimeout(4000, () => c.destroy());
  });
  const status = (t) => Number((/^HTTP\/1\.1 (\d+)/.exec(t) || [])[1] || 0);
  const got = status(await raw(request));
  const after = status(await raw('GET /admin/api HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
  ok(name, want.includes(got) && after === 401 && child.exitCode === null, `(answered ${got}, afterwards ${after}, exit code ${child.exitCode})`);
  child.kill(); await new Promise((r) => { child.on('exit', r); setTimeout(r, 1500); });
  rmSync(dir, { recursive: true, force: true });
}
const get = (target, header = '') => `GET ${target} HTTP/1.1\r\nHost: x\r\n${header}Connection: close\r\n\r\n`;
await Promise.all([
  one('GET //', get('//'), [400]),
  one('GET http://[', get('http://['), [400]),
  one('session cookie with 64 accented letters', get('/admin/api', `Cookie: ops=x|9999999999999.${'\u00e9'.repeat(64)}\r\n`), [401]),
  one('bearer of the right length in accented letters', get('/admin/api', `Authorization: Bearer ${'\u00e9'.repeat(40)}\r\n`), [401]),
]);
console.log(failed ? `${failed} FAILED` : 'ALL CHECKS PASSED');
process.exit(failed ? 1 : 0);
