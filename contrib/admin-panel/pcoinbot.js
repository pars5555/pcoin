// The browser half of /pcoinbot (pcoinbot.mjs), and of the on/off switch on /ai:
//
//   1. while something is asked for and not confirmed, look every few seconds, then show the new state;
//   2. test a model without leaving the page, so that unsaved changes stay;
//   3. find, copy and undo in the instructions.
//
// The page works without it: every button is an ordinary form.
(function () {
  'use strict';

  const page = document.querySelector('[data-pb-page]');
  if (!page) return;
  const all = (sel, root) => [...(root || document).querySelectorAll(sel)];

  // The forms with changes that are not saved yet (unsaved.js).
  const unsaved = () => (window.unsavedForms ? window.unsavedForms() : []);

  // A field with a wrong number inside the closed "Advanced" part: the browser cannot show its message there,
  // and the Save button would seem to do nothing.
  document.addEventListener('invalid', (ev) => {
    const part = ev.target.closest('details');
    if (part) part.open = true;
  }, true);

  // ---- 1. waiting for the bot's server ------------------------------------------------------------

  let waiting = page.dataset.pbWaiting.split(' ').filter(Boolean);      // what this page shows as not confirmed
  let polls = 0, poller = 0, mine = '';                                 // mine: the id of a test started on this page
  function watch() {
    polls = 0;
    if (!poller) poller = setInterval(poll, Number(page.dataset.pbEvery) * 1000 || 3000);
  }
  function stop() { clearInterval(poller); poller = 0; }

  async function poll() {
    polls += 1;
    let now = null;
    try {
      const r = await fetch(page.dataset.pbStatus, { headers: { accept: 'application/json' }, cache: 'no-store' });
      if (r.ok) now = await r.json();
    } catch (e) { /* no answer, or signed out: the next try, or the owner's own reload, will tell */ }
    const test = now && now.test;
    if (test && test.id === mine) { mine = ''; tested(test.model, test.ok ? 'ok' : 'bad', test.text); }
    const answered = now ? waiting.filter((k) => !now[k + 'Pending']) : [];
    const late = polls >= 60;                                // three minutes: loaded again, the page says that this is late
    if (late && mine) { mine = ''; tested(testing, 'bad', 'no answer from the bot\'s server in 3 minutes'); }
    if (answered.length || (late && waiting.length)) {
      if (!unsaved().length) { stop(); window.location.reload(); return; }
      // Loading the page again would throw away what is being typed.
      if (answered.includes('test') && test) tested(test.model, test.ok ? 'ok' : 'bad', test.text);
      answered.forEach((k) => all('[data-pb-asked="' + k + '"]').forEach((e) => {
        e.className = 'xf-msg good';
        e.textContent = 'The bot\'s server has answered. You see its answer when this page is loaded again. '
          + 'That did not happen by itself, because you have changes that are not saved.';
      }));
      waiting = waiting.filter((k) => !answered.includes(k));
    }
    if (late || (!waiting.length && !mine)) stop();
  }
  if (waiting.length) watch();

  // ---- 2. testing a model --------------------------------------------------------------------------

  let testing = '';
  const rowOf = (id) => all('[data-mp-row]').find((r) => r.dataset.id === id);
  const buttons = (off) => all('[data-pb-test]').forEach((b) => { b.disabled = off; });
  function result(id, cls, words) {
    const row = rowOf(id);
    const place = row && row.querySelector('[data-pb-result]');
    if (!place) return;
    place.textContent = words;
    place.className = 'small ' + cls;
  }
  function tested(id, cls, words) { result(id, cls, words); buttons(false); }

  document.addEventListener('click', async (ev) => {
    const b = ev.target instanceof Element ? ev.target.closest('[data-pb-test]') : null;
    if (!b || b.disabled) return;
    ev.preventDefault();                                     // else it is sent like any form and the page is left
    testing = b.value;
    buttons(true);                                           // one test at a time: the server keeps one request
    result(testing, 'warn', 'asked for, this takes 15 seconds or more');
    try {
      // getAttribute: the form has a field called "action", and form.action would be that field.
      const r = await fetch(b.form.getAttribute('action'), {
        method: 'POST', headers: { accept: 'application/json' },
        body: new URLSearchParams({ action: 'test_model', test_model: testing }),
      });
      const got = await r.json();
      if (!got.ok) return tested(testing, 'bad', got.error || 'not asked for');
      mine = got.id;
      watch();
    } catch (e) {
      tested(testing, 'bad', 'not asked for: the panel did not answer. Are you still signed in?');
    }
  });

  // ---- 3. the instructions --------------------------------------------------------------------------

  const text = document.querySelector('[data-pb-text]');
  if (!text) return;
  const one = (name) => document.querySelector('[data-pb-' + name + ']');
  one('tools').hidden = false;
  const first = text.value;
  text.addEventListener('input', () => { one('size').textContent = text.value.length.toLocaleString('en-US') + ' characters'; });

  let from = 0;
  function find() {
    const word = one('find').value.toLowerCase();
    if (!word) return;
    const hay = text.value.toLowerCase();
    let at = hay.indexOf(word, from);
    if (at < 0) at = hay.indexOf(word);                      // from the top again
    one('find').style.borderColor = at < 0 ? 'var(--red)' : '';
    if (at < 0) return;
    from = at + word.length;
    text.focus();
    text.setSelectionRange(at, from);
    const lines = text.value.slice(0, at).split('\n').length, of = text.value.split('\n').length;
    text.scrollTop = Math.max(0, lines / of * text.scrollHeight - text.clientHeight / 2);
  }
  one('next').addEventListener('click', find);
  one('find').addEventListener('input', () => { from = 0; one('find').style.borderColor = ''; });
  one('find').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); find(); } });
  one('undo').addEventListener('click', () => {
    text.value = first;
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  one('copy').addEventListener('click', async () => {
    let words = 'Copied';
    try { await navigator.clipboard.writeText(text.value); } catch (e) { text.focus(); text.select(); words = 'Press Ctrl+C'; }
    one('copy').textContent = words;
    setTimeout(() => { one('copy').textContent = 'Copy all'; }, 2000);
  });
})();
