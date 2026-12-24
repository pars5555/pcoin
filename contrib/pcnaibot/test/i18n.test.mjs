// The bot's languages (lib/i18n.mjs, lib/locales/*).
//
// Pinned:
//   * every language has exactly English's keys, with the same placeholders, the same HTML tags and
//     the literal commands / SUPPORT / #N kept (test/locale-check.mjs);
//   * every key the code asks for exists in English (a missing one would show a user its name);
//   * Telegram's language_code maps to ours, anything else to English;
//   * a menu label in ANY language is recognised, and no two actions share a label.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { t, detectLang, detectLangFromText, learnLang, LANG_CODES, DICTS, everyLabel, whenLabel } from '../lib/i18n.mjs';
import { compareLocale } from './locale-check.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('every language has every text, with the same placeholders, tags and literals', () => {
  // English against itself: the lengths Telegram allows hold for it too.
  for (const code of LANG_CODES) {
    assert.deepEqual(compareLocale(DICTS.en, DICTS[code]), [], code);
  }
  assert.deepEqual(readdirSync(join(ROOT, 'lib', 'locales')).map((f) => f.replace('.mjs', '')).sort(), [...LANG_CODES].sort());
});

test('every key the code uses exists in English, and every English key is used', () => {
  const files = ['bot.mjs', 'watch.mjs', ...readdirSync(join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs')).map((f) => join('lib', f))];
  const src = files.map((f) => readFileSync(join(ROOT, f), 'utf8')).join('\n');
  const used = new Set([...src.matchAll(/\bt\(\s*[\w.?()]+\s*,\s*'([a-z_]+\.[a-z0-9_.]+)'/g)].map((m) => m[1]));
  // Keys built at run time: refuse.<reason>, fail.<what>.<how>, pcn.st.<status>, shape.<shape>,
  // kb.<action>, cmd.<command>, ex.<example>, card.st.<status> (passed to setCardStatus).
  const dynamic = /^(refuse|fail|pcn\.st|shape|kb|cmd|ex|card\.st)\./;
  for (const k of used) assert.ok(Object.hasOwn(DICTS.en, k), `the code asks for ${k}, which en.mjs does not have`);
  for (const m of src.matchAll(/setCardStatus\([^,]+,[^,]+,\s*'([a-z_.]+)'/g)) assert.ok(Object.hasOwn(DICTS.en, m[1]), m[1]);
  const unused = Object.keys(DICTS.en).filter((k) => !used.has(k) && !dynamic.test(k) && !src.includes(`'${k}'`));
  assert.deepEqual(unused, [], 'texts nothing uses');
});

test('a command stays as it is typed, in every language', () => {
  const commands = Object.keys(DICTS.en).filter((k) => k.startsWith('cmd.')).map((k) => `/${k.slice(4)}`);
  assert.ok(commands.includes('/picture') && commands.includes('/video'));
  for (const c of commands) {
    assert.deepEqual(compareLocale({ 'a.b': `Send ${c} again.` }, { 'a.b': `Schick noch einmal ${c}.` }), [], c);
    assert.deepEqual(compareLocale({ 'a.b': `Send ${c} again.` }, { 'a.b': 'Schick es noch einmal.' }), [`a.b: "${c}" must stay exactly as in English`]);
  }
});

test('t() fills placeholders, leaves unknown ones, and falls back to English', () => {
  assert.equal(t('en', 'invite.joined', { n: 3 }), 'Joined: <b>3</b>');
  assert.equal(t('en', 'invite.joined'), 'Joined: <b>{n}</b>');
  assert.equal(t('xx', 'kb.help'), DICTS.en['kb.help']);
  assert.equal(t('en', 'no.such.key'), 'no.such.key');
  assert.notEqual(t('hy', 'kb.help'), t('en', 'kb.help'), 'Armenian is not English');
});

test("Telegram's language_code picks our language, or English", () => {
  assert.equal(detectLang('hy'), 'hy');
  assert.equal(detectLang('ru-RU'), 'ru');
  assert.equal(detectLang('es_MX'), 'es');
  assert.equal(detectLang('pt-br'), 'en');
  assert.equal(detectLang(undefined), 'en');
  assert.equal(detectLang(''), 'en');
});

test('menu labels are distinct across actions in every language', () => {
  const owner = new Map();
  for (const k of ['models', 'picture', 'video', 'chats', 'balance', 'topup', 'invite', 'language', 'clear', 'help']) {
    for (const label of everyLabel(`kb.${k}`)) {
      assert.ok(!owner.has(label) || owner.get(label) === k, `"${label}" means both ${owner.get(label)} and ${k}`);
      owner.set(label, k);
    }
  }
});

test('dates are UTC with Latin digits in every language', () => {
  for (const code of LANG_CODES) {
    const s = whenLabel(code, 1790000000);
    assert.match(s, /\d/, code);
    assert.doesNotMatch(s, /[٠-٩۰-۹]/, `${code}: ${s}`);
  }
});

test('a message says its language only when the script is unmistakable', () => {
  assert.equal(detectLangFromText('Դ տառը փոխիր Ղ-ով'), 'hy');
  assert.equal(detectLangFromText('сделай картинку лисы'), 'ru');
  assert.equal(detectLangFromText('یک تصویر از روباه بساز'), 'fa');
  assert.equal(detectLangFromText('ماذا يمكنك أن تفعل؟'), 'ar', 'the same script as Persian, other letters');
  assert.equal(detectLangFromText('سلام'), null, 'a word both have');
  assert.equal(detectLangFromText('Що ти вмієш робити?'), null, 'Ukrainian is not Russian, and we have no Ukrainian');
  assert.equal(detectLangFromText('Шта све умеш да урадиш, пријатељу?'), null, 'nor is Serbian');
  assert.equal(detectLangFromText('آپ کیا کر سکتے ہیں؟'), null, 'Urdu is not Persian');
  assert.equal(detectLangFromText('yes'), null, 'too short to tell');
  assert.equal(detectLangFromText('make it a red fox please'), null, 'Latin script is shared by four languages');
  assert.equal(detectLangFromText(''), null);
});

test('the menus learn a language from how a person writes, not from a text they paste', () => {
  const learn = (text, menus = 'en', home = 'en') => learnLang(text, { menus, home });
  assert.equal(learn('Привет, что ты умеешь?'), 'ru');
  assert.equal(learn('Сделай картинку лисы в стиле Pixar, пожалуйста'), 'ru', 'a foreign name in it');
  assert.equal(learn('Բարև, ի՞նչ կարող ես անել'), 'hy');
  assert.equal(learn('Привет, что ты умеешь?', 'ru'), null, 'known already');
  // To be translated, or quoted: it does not begin and end in that language, is long, or has the menus' own words around it.
  assert.equal(learn('Translate this: Привет, как дела?'), null);
  assert.equal(learn('Привет, как дела? -- what does it mean'), null);
  assert.equal(learn('Привет '.repeat(60)), null, 'a pasted text');
  assert.equal(learn('Привет, как дела? սա ի՞նչ է նշանակում, բարև', 'hy'), null);
  assert.equal(learn('Привет, как дела?', 'hy'), 'ru', 'nothing but the other language: it is theirs');
  // Persian and Arabic share a script: the letters decide between them.
  assert.equal(learn('ماذا يمكنك أن تفعل؟', 'fa'), 'ar');
  assert.equal(learn('چه کارهایی می‌توانی بکنی؟', 'ar'), 'fa');
  // The way back, for menus that followed one message too many: a sentence in Latin letters.
  assert.equal(learn('please answer me in English', 'ru', 'en'), 'en');
  assert.equal(learn('por favor, en español', 'ru', 'es'), 'es', 'to what Telegram says, not to English');
  assert.equal(learn('OK thanks', 'ru', 'en'), null, 'two words are not a sentence');
  assert.equal(learn('privet kak dela segodnya', 'ru', 'ru'), null, 'Russian in Latin letters stays Russian');
  assert.equal(learn('hello my dear friend', 'en', 'de'), null, 'Latin menus say nothing wrong');
  for (const s of ['', '👍', '12345', null]) assert.equal(learn(s), null);
});
