// The things to try under 🎨 Picture and 🎬 Video (lib/examples.mjs), and the words that make a clip go on.
//
// Pinned: a tap makes the card with no chat model between, so nobody would notice a request that the code refuses,
// or a button without words in somebody's language.

import test from 'node:test';
import assert from 'node:assert/strict';

import { EXAMPLES, GO_ON } from '../lib/examples.mjs';
import { validateProposal } from '../lib/studio.mjs';
import { unsafePrompt } from '../lib/content-filter.mjs';
import { t, DICTS, LANG_CODES } from '../lib/i18n.mjs';
import { OFFER, SETTINGS, freshDb, addItem } from './fixtures.mjs';

// What stands on the card is the button from its first letter on (bot.mjs exampleCard).
const words = (button) => button.replace(/^\P{L}+/u, '');
const order = (db, input) => validateProposal(db, 7, input, { offer: OFFER, settings: SETTINGS });

test('a tap on an example is an order the bot takes: a new picture or video of its kind and shape, in every language', () => {
  const db = freshDb();
  for (const [key, ex] of Object.entries(EXAMPLES)) {
    for (const code of LANG_CODES) {
      const summary = words(t(code, `ex.${key}`));
      const { spec, error } = order(db, { ...ex, summary });
      assert.equal(error, undefined, `${key}, ${code}`);
      assert.deepEqual([spec.kind, spec.shape, spec.prompt, spec.summary], [ex.kind, ex.shape, ex.prompt, summary]);
      assert.deepEqual([spec.sources, spec.startItemId, spec.newVersionOf, spec.mode], [[], null, null, null], 'made from words alone');
    }
  }
});

test('every example has a button in every language, an emoji and then words, and no button is without its example', () => {
  for (const code of LANG_CODES) {
    const buttons = Object.keys(DICTS[code]).filter((k) => k.startsWith('ex.'));
    assert.deepEqual(buttons.sort(), Object.keys(EXAMPLES).map((k) => `ex.${k}`).sort(), code);
    for (const k of buttons) assert.match(DICTS[code][k], /^\p{RGI_Emoji} \p{L}/v, `${code} ${k}`);
  }
});

test('what goes to the picture and video models is English, and nothing the bot itself refuses', () => {
  for (const prompt of [...Object.values(EXAMPLES).map((ex) => ex.prompt), GO_ON]) {
    assert.match(prompt, /^[\p{Script=Latin}\p{P}\p{N} ]+$/u);
    assert.match(prompt, /\bthe\b/, `not English: ${prompt}`);
    assert.equal(unsafePrompt(prompt), false, prompt);
  }
});

// A prompt may be 4,000 characters long, and one that is longer is refused, not cut. So the bot keeps the first 3,500
// of the clip's own words (bot.mjs longerCard), and what is added has to fit into the rest.
test('a clip goes on from the words it was made of, long ones too, and from none when the user sent it', () => {
  const db = freshDb();
  const clip = addItem(db, { kind: 'video', seconds: 5.04 });
  const goOn = (made) => order(db, { kind: 'video', mode: 'extend', sources: [clip], prompt: `${made}\n${GO_ON}`, summary: t('en', 'longer.summary') });
  for (const made of ['', EXAMPLES.v1.prompt, `${EXAMPLES.v1.prompt}\n${GO_ON}`, 'w'.repeat(3500)]) {
    const { spec, error } = goOn(made);
    assert.equal(error, undefined, `${made.length} characters`);
    assert.deepEqual([spec.mode, spec.sources, spec.prompt], ['extend', [clip], `${made}\n${GO_ON}`.trim()]);
  }
  assert.match(goOn('w'.repeat(4000 - GO_ON.length)).error, /too long/, 'one character too many');
});
