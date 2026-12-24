// What belongs together is answered together: lib/gather.mjs, with a clock of our own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gatherer, quietAfter, follows } from '../lib/gather.mjs';

const CHAT = 7;
const typed = (text, more = {}) => ({ text, typed: true, forwarded: false, starts: false, album: null, ...more });
const forwarded = (text, more = {}) => ({ text, typed: false, forwarded: true, starts: false, album: null, ...more });
const photo = (album, text = '', more = {}) => ({ text, typed: false, forwarded: false, starts: false, album, ...more });
const long = 'word '.repeat(600);                       // 3,000 characters: Telegram may have cut it here

test('how long a message is given for its next part', () => {
  assert.equal(quietAfter(photo('A')), 1200);
  assert.equal(quietAfter(forwarded('news')), 800);
  assert.equal(quietAfter(typed('hello')), 400);
  assert.equal(quietAfter(typed(long)), 1500);
  // A voice message, a sticker, a single photo with words: nothing can belong to it.
  assert.equal(quietAfter({ text: '', typed: false, forwarded: false, starts: false, album: null }), 0);
});

test('what belongs to the message before it', () => {
  const yes = [
    ['the next photo of an album', photo('A'), photo('A', 'make these blue')],
    ['a photo of an album somebody forwarded', photo('A', '', { forwarded: true }), photo('A', '', { forwarded: true })],
    ['a forwarded message behind the words typed with it', forwarded('news'), typed('is this true?')],
    ['one forwarded message after another', forwarded('second'), forwarded('first')],
    ['the rest of a long text', typed('…the end'), typed(long)],
  ];
  const no = [
    ['a photo of another album', photo('B'), photo('A')],
    ['two short messages', typed('and Berlin?'), typed('what is the capital of France?')],
    ['words typed after a forwarded message', typed('is this true?'), forwarded('news')],
    ['a reply, after a long text', typed('why?', { starts: true }), typed(long)],
    ['a voice message', { text: '', typed: false, forwarded: false, starts: false, album: null }, typed(long)],
    ['a photo, after words', photo(null, 'and this one'), typed('look')],
  ];
  for (const [what, part, last] of yes) assert.equal(follows(part, last), true, what);
  for (const [what, part, last] of no) assert.equal(!!follows(part, last), false, what);
});

test('a gathering is open for its moment, and each part gives it another one', () => {
  let now = 1000;
  const g = gatherer({ clock: () => now });
  const first = g.begin(CHAT, 1, typed(long));
  now += 1400;
  assert.equal(g.join(CHAT, 1, typed(long)), first);
  now += 1400;                                           // later than the first moment, within the second
  assert.equal(g.join(CHAT, 1, typed('the end')), first);
  assert.equal(first.parts.length, 3);
  now += 400;
  assert.equal(g.join(CHAT, 1, typed('something new')), null);
  assert.equal(first.parts.length, 3);
});

test('a photo that comes late still belongs to its album, until somebody has looked at that', async () => {
  let now = 1000;
  const g = gatherer({ clock: () => now });
  const album = g.begin(CHAT, 1, photo('A'));
  now += 60_000;                                         // it waits for the answer before it
  assert.equal(g.join(CHAT, 1, photo('A', 'a story from these')), album);
  now += 60_000;
  assert.equal((await g.all(CHAT, album)).length, 2);
  assert.equal(g.join(CHAT, 1, photo('A')), null);
});

test('chats do not mix, neither two people nor two saved chats of one', () => {
  const g = gatherer({ clock: () => 1000 });
  const mine = g.begin(CHAT, 1, forwarded('one'));
  assert.equal(g.join(8, 1, forwarded('two')), null);
  assert.equal(g.join(CHAT, 2, forwarded('two')), null);
  assert.equal(g.join(CHAT, 1, forwarded('two')), mine);
});

test('all() waits until the moment has passed, also for one that came meanwhile', async () => {
  const g = gatherer();
  const started = Date.now();
  const one = g.begin(CHAT, 1, typed('look at this:'));
  const parts = g.all(CHAT, one);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(g.join(CHAT, 1, forwarded('news')), one);
  assert.deepEqual((await parts).map((p) => p.text), ['look at this:', 'news']);
  const took = Date.now() - started;
  assert.ok(took >= 990 && took < 3000, `${took} ms`);
  assert.equal(g.join(CHAT, 1, forwarded('more')), null);
});

test('a new gathering takes the place of the one before, which still gets its own parts', async () => {
  let now = 1000;
  const g = gatherer({ clock: () => now });
  const a = g.begin(CHAT, 1, typed('first'));
  const b = g.begin(CHAT, 1, typed('second'));
  now += 5000;
  assert.deepEqual((await g.all(CHAT, a)).map((p) => p.text), ['first']);
  // Taking the first one away has not closed the second.
  now = 1100;
  assert.equal(g.join(CHAT, 1, forwarded('news')), b);
});
