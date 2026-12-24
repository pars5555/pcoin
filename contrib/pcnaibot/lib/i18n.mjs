// The languages the bot speaks (owner, 2026-09-26: "we need multilingual same as webcrafter").
//
// webbuilderbot's eight. Telegram's language_code when the account is created, then the language the user
// writes in (learnLang), then whatever they pick (/language, 🌐 on the menu), which nothing changes any more.
// Stored in users.lang (and lang_picked); the watcher, a separate process, reads the same column.
//
// Texts live in lib/locales/<code>.mjs, one object per language with the SAME keys as en.mjs --
// test/i18n.test.mjs refuses a missing key, a key English does not have, a placeholder that differs,
// or HTML tags that differ. {name} placeholders are filled by t(); values are inserted as given, so
// the caller escapes anything that came from a user.
//
// A missing text falls back to English, never to the key's name (webbuilderbot showed users raw
// keys when a row was missing).
//
// These texts are the bot's own screens, buttons, cards and notices. The assistant speaks every language its
// model does: the one the user writes in, and the one picked here when that shows none (lib/studio.mjs systemPrompt).

import en from './locales/en.mjs';
import ru from './locales/ru.mjs';
import hy from './locales/hy.mjs';
import fa from './locales/fa.mjs';
import ar from './locales/ar.mjs';
import fr from './locales/fr.mjs';
import de from './locales/de.mjs';
import es from './locales/es.mjs';

export const LANGS = Object.freeze({
  en: { name: 'English', flag: '🇬🇧', locale: 'en-GB' },
  ru: { name: 'Русский', flag: '🇷🇺', locale: 'ru-RU' },
  hy: { name: 'Հայերեն', flag: '🇦🇲', locale: 'hy-AM' },
  fa: { name: 'فارسی', flag: '🇮🇷', locale: 'fa-IR-u-nu-latn' },
  ar: { name: 'العربية', flag: '🇸🇦', locale: 'ar-u-nu-latn' },
  fr: { name: 'Français', flag: '🇫🇷', locale: 'fr-FR' },
  de: { name: 'Deutsch', flag: '🇩🇪', locale: 'de-DE' },
  es: { name: 'Español', flag: '🇪🇸', locale: 'es-ES' },
});
export const LANG_CODES = Object.keys(LANGS);
export const DICTS = Object.freeze({ en, ru, hy, fa, ar, fr, de, es });

export const isLang = (code) => typeof code === 'string' && Object.hasOwn(LANGS, code);

// The language a MESSAGE is written in, or null when it does not say. English, French, German and Spanish
// share the Latin script, and guessing between them from a short message is how a user gets switched by
// accident. A "yes", a number or an emoji returns null too, so the stored choice stands.
//
// A SCRIPT IS NOT A LANGUAGE. Arabic and Persian share one, and so do Russian, Ukrainian and Serbian: the
// letters only one of them has decide, and without any the answer is "not known" (2026-12-24: until then
// every Arabic message counted as Persian).
const SCRIPTS = [['hy', /[Ա-֏]/], ['ru', /[Ѐ-ӿ]/], ['fa', /[؀-ۿ]/]];
const count = (text, re) => (text.match(re) ?? []).length;
export function detectLangFromText(text) {
  const s = String(text ?? '');
  const counts = {};
  for (const ch of s) {
    for (const [code, re] of SCRIPTS) if (re.test(ch)) { counts[code] = (counts[code] ?? 0) + 1; break; }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total < 3) return null;
  const [code, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  if (n / total < 0.6) return null;
  if (code === 'ru') return /[іїєґўђјљњћџ]/i.test(s) ? null : 'ru';    // Ukrainian, Belarusian, Serbian …
  if (code === 'fa') {
    if (/[ٹڈڑںے]/.test(s)) return null;                                  // Urdu
    const persian = count(s, /[پچژگکی]/g);
    const arabic = count(s, /[ةىيكأإؤ]/g);
    return persian > arabic ? 'fa' : arabic > persian ? 'ar' : null;
  }
  return code;
}

// What a message says about the language of the MENUS, while that is only our guess: the code to use from
// now on, or null to keep it. `menus` is the present one, `home` the one Telegram names for the user.
//
// A text sent to be translated is not in the user's own language, so only a short message counts that begins
// and ends in the other script and has no word in the script of the menus (2026-12-24: one Russian sentence
// to translate turned every menu of an Armenian user Russian). And there is a way back: when the menus follow
// another script and the user then writes in Latin letters, `home` is the better guess again.
const SCRIPT_OF = { hy: /\p{Script=Armenian}/u, ru: /\p{Script=Cyrillic}/u, fa: /\p{Script=Arabic}/u, ar: /\p{Script=Arabic}/u };
const LEARN_MAX_CHARS = 300;
export function learnLang(text, { menus, home }) {
  const s = String(text ?? '');
  const words = s.match(/[\p{L}\p{M}]+/gu) ?? [];
  if (!words.length || [...s].length > LEARN_MAX_CHARS) return null;
  const latin = words.filter((w) => /^\p{Script=Latin}/u.test(w)).length;
  if (latin === words.length) return latin >= 3 && SCRIPT_OF[menus] && isLang(home) && !SCRIPT_OF[home] ? home : null;
  const spoken = detectLangFromText(s);
  if (!spoken || spoken === menus) return null;
  const theirs = SCRIPT_OF[spoken];
  if (!theirs.test(words[0]) || !theirs.test(words.at(-1)) || latin * 3 > words.length) return null;
  const ours = SCRIPT_OF[menus];                 // Persian and Arabic share theirs: the letters have decided
  return ours && ours.source !== theirs.source && ours.test(s) ? null : spoken;
}

// Telegram's language_code ('ru', 'pt-br', 'hy') -> one of ours, or English.
export function detectLang(languageCode) {
  const c = String(languageCode ?? '').toLowerCase().split(/[-_]/)[0];
  return isLang(c) ? c : 'en';
}

export function t(lang, key, vars = {}) {
  let s = DICTS[isLang(lang) ? lang : 'en'][key];
  if (typeof s !== 'string') s = en[key];
  if (typeof s !== 'string') return key; // a programming error; the i18n test makes it unreachable
  return s.replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(vars, k) && vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

// The language of a chat, from its user row. Unknown -> English.
export function langOf(db, chatId) {
  const r = db.prepare('SELECT lang FROM users WHERE chat_id = ?').get(chatId);
  return isLang(r?.lang) ? r.lang : 'en';
}

// A button label in every language -- the menu keyboard sends its label back as text, and a user
// who switched language may still tap a keyboard drawn in the old one.
export function everyLabel(key) {
  return new Set(LANG_CODES.map((c) => t(c, key)));
}

// "26 Sep 14:05" in the user's language, UTC, Latin digits.
export function whenLabel(lang, sec) {
  try {
    return new Intl.DateTimeFormat(LANGS[isLang(lang) ? lang : 'en'].locale, {
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC',
    }).format(new Date(sec * 1000));
  } catch {
    return new Date(sec * 1000).toISOString().slice(5, 16).replace('T', ' ');
  }
}
