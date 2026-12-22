// Whose wPCN payment is it? The last five digits of its amount say (2026-12-22, migration 019).
//
// Everybody pays one address and pastes the transaction hash, and every payment is public on BscScan
// the moment it is made. So knowing a hash proves nothing, and neither does naming its sender: the
// first account to paste a hash got the credit, whoever had paid. The one thing only the payer
// chooses is the amount. wPCN has 8 decimals, so each user has a five-digit tag of their own, and a
// payment is theirs when its amount in 1e-8 units ends in it.
//
// The tag does not have to stay secret. Anybody can read it off an old payment, and it gets them
// nothing: a stranger's paste is refused because the amount carries somebody ELSE'S tag.
//
// Drawn at random and written down, never computed from the chat id: a formula can give two users
// the same one, and whoever knows it could look for an account whose tag fits a given payment.

import { randomInt } from 'node:crypto';
import { immediate, nowSec } from './db.mjs';

const TAG_SPACE = 100_000n;

// Multiples of 100 are never given out. People type amounts with a few decimals (12.5, 0.1234), those
// end in 00, and an ordinary amount must not be anybody's by accident.
const usable = (n) => n % 100 !== 0;
export const TAGS_TOTAL = 99_000; // of 1..99999

export const tagText = (tag) => String(tag).padStart(5, '0');
export const tagExample = (tag) => `50.000${tagText(tag)}`;
// `raw` is the amount in 1e-8 units, a BigInt (or its decimal string) from the chain to here. Never a
// double: past 2^53 a double drops exactly the digits this reads.
export const tagOfAmount = (raw) => Number(BigInt(raw) % TAG_SPACE);

const tagRow = (db, chatId) => db.prepare('SELECT tag FROM wpcn_tags WHERE chat_id = ?').get(chatId)?.tag ?? null;
export const tagOwner = (db, tag) => db.prepare('SELECT chat_id FROM wpcn_tags WHERE tag = ?').get(tag)?.chat_id ?? null;
export const tagsUsed = (db) => db.prepare('SELECT COUNT(*) n FROM wpcn_tags').get().n;

// This user's tag: given out the first time it is needed, the same for ever after. null when none is
// left -- the caller then leaves the payment to a person.
export function tagFor(db, chatId) {
  return tagRow(db, chatId) ?? immediate(db, () => {
    const already = tagRow(db, chatId); // another process may have drawn it since
    if (already !== null) return already;
    const used = new Set(db.prepare('SELECT tag FROM wpcn_tags').pluck().all());
    const free = [];
    for (let n = 1; n < Number(TAG_SPACE); n++) if (usable(n) && !used.has(n)) free.push(n);
    if (!free.length) return null;
    const tag = free[randomInt(free.length)];
    db.prepare('INSERT INTO wpcn_tags (chat_id, tag, created_at) VALUES (?,?,?)').run(chatId, tag, nowSec());
    return tag;
  });
}
