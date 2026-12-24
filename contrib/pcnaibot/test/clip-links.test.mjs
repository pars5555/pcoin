// The short-lived links the video service fetches a clip from (lib/clip-links.mjs).
//
// Pinned: only a stored clip is served, under its own unguessable name, until its job is done or its
// time is up; everything else is the same 404; the log never has the link.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { clipLinks } from '../lib/clip-links.mjs';

const CLIP = Buffer.from('0123456789');

// A server on a free port, and a way to ask it for the path a link has.
async function open(t, over = {}) {
  const links = clipLinks({ base: 'https://clips.example', port: 0, ...over });
  const port = await links.listen();
  t.after(() => links.close());
  const ask = (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
  return { links, ask };
}
const pathOf = (link) => new URL(link).pathname;

test('a stored clip is served whole, privately, under a name nobody can guess', async (t) => {
  const { links, ask } = await open(t, { base: 'https://clips.example/' });
  const link = links.put(CLIP, 1);
  assert.match(link, /^https:\/\/clips\.example\/[0-9a-f]{48}\.mp4$/);
  assert.notEqual(links.put(CLIP, 1), link);
  const r = await ask(pathOf(link));
  assert.equal(r.status, 200);
  assert.equal(r.body, '0123456789');
  assert.equal(r.headers['content-type'], 'video/mp4');
  assert.equal(r.headers['cache-control'], 'private, no-store');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['content-length'], '10');
  const head = await ask(pathOf(link), { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers['content-length'], head.body], [200, '10', '']);
});

test('ranges: a part, an open end, the last bytes; one past the end is 416, an unreadable one is ignored', async (t) => {
  const { links, ask } = await open(t);
  const path = pathOf(links.put(CLIP, 1));
  const get = async (range) => { const r = await ask(path, { headers: { range } }); return [r.status, r.headers['content-range'], r.body]; };
  assert.deepEqual(await get('bytes=0-3'), [206, 'bytes 0-3/10', '0123']);
  assert.deepEqual(await get('bytes=8-'), [206, 'bytes 8-9/10', '89']);
  assert.deepEqual(await get('bytes=5-999'), [206, 'bytes 5-9/10', '56789']);
  assert.deepEqual(await get('bytes=-2'), [206, 'bytes 8-9/10', '89']);
  assert.deepEqual(await get('bytes=-999'), [206, 'bytes 0-9/10', '0123456789']);
  for (const r of ['bytes=10-', 'bytes=-0']) assert.deepEqual(await get(r), [416, 'bytes */10', '']);
  for (const r of ['bytes=5-2', 'bytes=-', 'bytes=0-1,3-4', 'items=0-1']) assert.deepEqual(await get(r), [200, undefined, '0123456789'], r);
});

test('everything else is a plain 404', async (t) => {
  const { links, ask } = await open(t);
  const path = pathOf(links.put(CLIP, 1));
  const name = path.slice(1);
  for (const p of ['/', `/${'0'.repeat(48)}.mp4`, path.replace('.mp4', ''), `/x/${name}`, `/../${name}`, `${path}/`, `${path}?a=1`, path.toUpperCase()]) {
    assert.deepEqual([(await ask(p)).status, (await ask(p)).body], [404, 'Not found\n'], p);
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) assert.equal((await ask(path, { method })).status, 404, method);
  assert.equal((await ask(path)).status, 200);
});

test('a base with a path works whether or not the web server takes the path off', async (t) => {
  const { links, ask } = await open(t, { base: 'https://bot.example/clips/' });
  const link = links.put(CLIP, 1);
  assert.match(link, /^https:\/\/bot\.example\/clips\/[0-9a-f]{48}\.mp4$/);
  assert.equal((await ask(pathOf(link))).status, 200);
  assert.equal((await ask(pathOf(link).replace('/clips', ''))).status, 200);
});

test('a link ends with its job, or when its time is up', async (t) => {
  let clock = 1000;
  const { links, ask } = await open(t, { ttlSec: 60, now: () => clock });
  const one = pathOf(links.put(CLIP, 1));
  const two = pathOf(links.put(CLIP, 2));
  links.done(1);
  links.done(99);
  assert.equal((await ask(one)).status, 404);
  clock += 59;
  assert.equal((await ask(two)).status, 200);
  clock += 1;
  assert.equal((await ask(two)).status, 404);
});

test('there is a limit to what waits in memory, and room again when a job is done', async (t) => {
  const { links } = await open(t, { maxTotalBytes: 15 });
  assert.ok(links.put(CLIP, 1));
  assert.equal(links.put(CLIP, 2), null);
  links.done(1);
  assert.ok(links.put(CLIP, 2));
  assert.equal(links.put(Buffer.alloc(0), 3), null);
});

test('no server, no link: before listen, after close, on a taken port, without https', async (t) => {
  const off = clipLinks({ base: 'https://clips.example', port: 0 });
  assert.equal(off.put(CLIP, 1), null);
  const port = await off.listen();
  assert.ok(off.put(CLIP, 1));
  const second = clipLinks({ base: 'https://clips.example', port });
  t.after(() => second.close());
  assert.equal(await second.listen(), null, 'a taken port is said in the log, not thrown');
  assert.equal(second.put(CLIP, 1), null);
  await off.close();
  await off.close();
  assert.equal(off.put(CLIP, 1), null);
  for (const base of ['http://clips.example', '', undefined, 'nonsense']) {
    const bad = clipLinks({ base, port: 0 });
    assert.equal(await bad.listen(), null);
    assert.equal(bad.put(CLIP, 1), null);
  }
});

test('the log says a link was made and used, and never the link', async (t) => {
  const { links, ask } = await open(t);
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...rest) => { lines.push(String(chunk)); return write(chunk, ...rest); });
  const path = pathOf(links.put(CLIP, 41));
  await ask(path);
  await ask(path);
  t.mock.restoreAll();
  const out = lines.join('');
  assert.match(out, /clip link made job=41/);
  assert.equal(out.match(/clip link used job=41/g).length, 1, 'a service reads a clip in many parts');
  assert.equal(out.includes(path.slice(1, 49)), false);
});
