// A short-lived https link to one clip, for the video service to fetch it from.
//
// WHY. Changing a clip needs the clip itself. The provider's own address of it lives 24 h, a data URI
// works only for a small one (3.7 MB was answered with HTTP 500, measured 2026-12-23), and Telegram's
// file address has the bot token in it, so it must never be given to anybody. What is left is an
// address of our own: this tiny server on the loopback, behind the web server that has the certificate.
//
// WHAT IT WILL SERVE. Only what put() stored, under a name nobody can guess (24 random bytes), until the
// job is done or the time is up. In memory only: a restart forgets every link. No folder, no listing,
// no other route -- everything else is the same 404, so an answer says nothing about what exists.
// The log says that a link was made and used, never the link.

import http from 'node:http';
import { randomBytes } from 'node:crypto';

import { log, errFields } from './log.mjs';
import { nowSec } from './time.mjs';

const NAME = /^\/([0-9a-f]{48})\.mp4$/;

// The bytes a Range header asks for, as [from, to] (both included). null = send everything: no
// header, or one we do not read (several ranges, another unit), which HTTP lets a server ignore.
// 'none' = it asks for bytes the clip does not have.
function rangeOf(header, length) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const last = Number(m[2]);
    return last > 0 ? [Math.max(0, length - last), length - 1] : 'none';
  }
  const from = Number(m[1]);
  if (m[2] !== '' && Number(m[2]) < from) return null;
  if (from >= length) return 'none';
  return [from, m[2] === '' ? length - 1 : Math.min(Number(m[2]), length - 1)];
}

// `base` is the public https address our web server passes on to `host`:`port`, with or without the
// path it has there. `now` is a clock in seconds.
export function clipLinks({ base, port, host = '127.0.0.1', ttlSec = 1200, maxTotalBytes = 80 * 1024 * 1024, now = nowSec }) {
  const root = String(base ?? '').replace(/\/+$/, '');
  let prefix = null;
  try { const u = new URL(root); if (u.protocol === 'https:') prefix = u.pathname.replace(/\/+$/, ''); } catch { /* said in listen() */ }
  const clips = new Map(); // name -> { buf, jobId, until, used }
  let timer = null;

  const prune = () => { for (const [name, c] of clips) if (c.until <= now()) clips.delete(name); };
  const held = () => { let n = 0; for (const c of clips.values()) n += c.buf.length; return n; };

  const server = http.createServer((req, res) => {
    req.resume(); // a body is never read
    prune();
    const path = prefix && req.url.startsWith(`${prefix}/`) ? req.url.slice(prefix.length) : req.url;
    const name = NAME.exec(path)?.[1];
    const clip = req.method === 'GET' || req.method === 'HEAD' ? clips.get(name) : undefined;
    if (!clip) {
      res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : 'Not found\n');
      return;
    }
    if (!clip.used) { clip.used = true; log.info('clip link used', { job: clip.jobId, method: req.method }); }
    const { buf } = clip;
    const headers = {
      'content-type': 'video/mp4', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes',
    };
    const range = req.method === 'GET' ? rangeOf(req.headers.range, buf.length) : null;
    if (range === 'none') {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${buf.length}`, 'content-length': 0 });
      res.end();
      return;
    }
    const part = range ? buf.subarray(range[0], range[1] + 1) : buf;
    res.writeHead(range ? 206 : 200, {
      ...headers, 'content-length': part.length,
      ...(range ? { 'content-range': `bytes ${range[0]}-${range[1]}/${buf.length}` } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : part);
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;

  return {
    // Resolves to the port in use, or to null when there is none: then put() gives no link, and a clip
    // that needs one is refused before anything is charged. It never stops the bot from starting.
    listen() {
      if (prefix === null) {
        log.error('clip links are off: the base address is not an https address');
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        server.on('error', (e) => { log.error('the clip link server failed', errFields(e)); resolve(null); });
        server.listen(port, host, () => {
          timer = setInterval(prune, 60000);
          timer.unref();
          resolve(server.address().port);
        });
      });
    },

    close() {
      clearInterval(timer);
      clips.clear();
      if (!server.listening) return Promise.resolve();
      return new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    },

    // The link, or null when there cannot be one now.
    put(buf, jobId) {
      prune();
      if (!server.listening || !Buffer.isBuffer(buf) || buf.length === 0) return null;
      if (held() + buf.length > maxTotalBytes) {
        log.warn('no clip link: too many clips are waiting', { job: jobId, bytes: buf.length, held: held() });
        return null;
      }
      const name = randomBytes(24).toString('hex');
      clips.set(name, { buf, jobId, until: now() + ttlSec, used: false });
      log.info('clip link made', { job: jobId, bytes: buf.length });
      return `${root}/${name}.mp4`;
    },

    // The job ended: its links stop working now.
    done(jobId) {
      for (const [name, c] of clips) if (c.jobId === jobId) clips.delete(name);
    },
  };
}
