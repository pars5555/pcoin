// Whose wPCN payment is it? The last five digits of its amount say (2026-12-22, migration 019).
//
// Everybody pays one address and pastes the transaction hash, and every payment is public on BscScan
// the moment it is made. So knowing a hash proves nothing, and neither does naming its sender: the
// first account to paste a hash got the credit, whoever had paid. The one thing only the payer
// chooses is the amount. wPCN has 8 decimals, so each user has a five-digit code of their own, and a
// payment is theirs when its amount in 1e-8 units ends in it.
//
// THE SHARED VERIFIER GIVES THE CODES OUT (contrib/wpcn-pay/codes.mjs) and says whose code an amount
// carries, since 2026-12-23. Every PCoin service is paid at the same address, so a code that only this
// bot knew protected its customers from each other and not from the customers of the other services.
// What is kept here is a copy, for the texts that name a code and for the owner's alert. It decides
// nothing.

import { immediate, nowSec } from './db.mjs';

export const tagText = (tag) => String(tag).padStart(5, '0');
export const tagExample = (tag) => `50.000${tagText(tag)}`;

export const tagOfChat = (db, chatId) => db.prepare('SELECT tag FROM wpcn_tags WHERE chat_id = ?').get(chatId)?.tag ?? null;
export const chatOfTag = (db, tag) => db.prepare('SELECT chat_id FROM wpcn_tags WHERE tag = ?').get(tag)?.chat_id ?? null;
export const tagsUsed = (db) => db.prepare('SELECT COUNT(*) n FROM wpcn_tags').get().n;

// Write down what the verifier answered. The same as before for ever -- unless its records had to be
// restored from a backup and the code is somebody else's now: then its answer counts here too.
export function saveTag(db, chatId, tag) {
  immediate(db, () => {
    db.prepare('DELETE FROM wpcn_tags WHERE tag = ? AND chat_id <> ?').run(tag, chatId);
    db.prepare('INSERT INTO wpcn_tags (chat_id, tag, created_at) VALUES (?,?,?) ON CONFLICT (chat_id) DO UPDATE SET tag = excluded.tag')
      .run(chatId, tag, nowSec());
  });
}
