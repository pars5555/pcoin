// What belongs together is answered together. One thing a person says often reaches the bot as several
// messages: an album is one per photo, clip or file, Telegram cuts a long text every 4,096 characters, and the words typed
// with a forwarded message come just before it. So each message is given a moment in which its next part may follow.
//
// A part is one message (bot.mjs handleMessage). Read here: `text`; `album`, its album's id or null;
// `forwarded`, sent on from somebody; `typed`, words the user typed and nothing else; `starts`, a reply or a
// command: it begins something of its own.

// A text this long may be the beginning of a cut one: the apps cut where a line or a word ends.
const MAY_GO_ON = 2000;

// How long to wait for more after this part, in ms. 0: nothing can belong to it.
export function quietAfter(p) {
  if (p.album) return 1200;
  if (p.forwarded) return 800;
  if (p.typed) return p.text.length >= MAY_GO_ON ? 1500 : 400;
  return 0;
}

export function follows(p, last) {
  if (p.album && p.album === last.album) return true;
  if (p.forwarded) return last.forwarded || last.typed;
  return p.typed && !p.starts && last.typed && last.text.length >= MAY_GO_ON;
}

// Per chat, what is being put together: { historyId, parts, until, later }. `later` is the caller's.
export function gatherer({ clock = Date.now } = {}) {
  const open = new Map();
  return {
    // Puts the part with those it belongs to and returns them, or null: it begins something of its own. A late
    // photo still belongs to its album while nobody has looked at that.
    join(chatId, historyId, part) {
      const g = open.get(chatId);
      if (!g || g.historyId !== historyId) return null;
      const last = g.parts.at(-1);
      const late = clock() >= g.until && !(part.album && part.album === last.album);
      if (late || !follows(part, last)) return null;
      g.parts.push(part);
      g.until = clock() + quietAfter(part);
      return g;
    },
    begin(chatId, historyId, part) {
      const g = { historyId, parts: [part], until: clock() + quietAfter(part), later: null };
      open.set(chatId, g);
      return g;
    },
    // All the parts, once the moment has passed. From then on nothing joins them.
    async all(chatId, g) {
      for (let left; (left = g.until - clock()) > 0;) await new Promise((r) => setTimeout(r, left));
      if (open.get(chatId) === g) open.delete(chatId);
      return g.parts;
    },
  };
}
