// Work in flight, with a ceiling, and a queue in front of it -- so THE POLL LOOP NEVER WAITS.
//
// The loop used to `await` a free slot before starting a chat turn. That held every later update
// until some turn finished -- including a Stars pre_checkout_query, which Telegram wants answered
// within 10 seconds or it fails the payment on the user's screen. webcrafter (webbuilderbot) cannot
// hit this, because its webhook handles each update in its own request; this is the same property
// for a long-polling loop (2026-09-27, owner: "do the same" as webcrafter's Stars).
//
// THE CEILING COUNTS THE READING OF MESSAGES, NOT THE WAIT FOR A MODEL. An answer takes a paid model up to
// four minutes, and a user's messages wait for each other: when each of them held a place here, one person
// who sent a dozen in a row left no place for anybody else -- not even for a button or a payment
// (2026-12-24). So bot.mjs hands the answer over to track() and gives the place back; the answers have a
// ceiling of their own (limiter, below).
//
// submit(fn)   runs fn() now if there is room, otherwise when something finishes; FIFO
// track(p)     counts a promise already running (a button's work, an answer) for a shutdown to wait for;
//              it takes no place
// pause()      starts nothing more -- for a shutdown; what waits is durable (lib/inbox.mjs)
// drain(ms)    resolves when nothing is running, or after `ms`; true if nothing is running
export function turnQueue(max) {
  const running = new Set();
  const waiting = [];
  let taken = 0;
  let paused = false;
  const track = (p) => { running.add(p); p.finally(() => running.delete(p)).catch(() => undefined); return p; };
  function pump() {
    while (!paused && waiting.length && taken < max) {
      const fn = waiting.shift();
      taken++;
      track(Promise.resolve().then(fn)).finally(() => { taken--; pump(); }).catch(() => undefined);
    }
  }
  return {
    running,
    waiting,
    track,
    submit(fn) { waiting.push(fn); pump(); },
    pause() { paused = true; },
    get paused() { return paused; },
    async drain(timeoutMs) {
      let timer;
      const timeout = new Promise((r) => { timer = setTimeout(r, timeoutMs); });
      // Work tracked while draining (a reply being sent) is waited for too.
      const idle = (async () => { while (running.size) await Promise.allSettled([...running]); })();
      await Promise.race([idle, timeout]);
      clearTimeout(timer);
      return running.size === 0;
    },
  };
}

// At most `max` at once, the others in the order they came: `const writing = limiter(8); await writing(fn)`.
export function limiter(max) {
  const waiting = [];
  let taken = 0;
  const next = () => { if (taken < max && waiting.length) { taken++; waiting.shift()(); } };
  return async (fn) => {
    await new Promise((go) => { waiting.push(go); next(); });
    try { return await fn(); } finally { taken--; next(); }
  };
}
