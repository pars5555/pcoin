// Orders a customer confirmed and did not get, for the alert in heartbeat-check.sh.
//
// On 2026-11-30 a customer pressed ✅ on three videos, every one failed at the provider within two
// seconds, and nobody but the customer knew for three weeks: the bot was up, its heartbeat was
// fresh, and a failed order was a line in a log.

// The provider's content filter said no to what was asked for. That is the filter doing its job.
const FILTERED = /DataInspection|content[ _-](filter|policy|moderation|safety)|moderat|inappropriate|nsfw|safety (system|filter|policy)/i;
export const isFiltered = (msg) => FILTERED.test(String(msg ?? ''));

// The provider cannot make anything for anybody just now, whatever status it says so with. The
// customer hears "busy, try again", not "your request was refused" with the provider's own words.
const OUTAGE = /no operator key|try again later|overloaded|temporarily|unavailable|under maintenance|could not connect/i;
export const isOutage = (msg) => OUTAGE.test(String(msg ?? '')) && !isFiltered(msg);

export const FAILED_WINDOW_SEC = 86400;
const MAX_IDS = 200;

// { count, ids, last } for the last 24 hours, newest first. An item that was made and could not be
// SENT is not here: the owner is told about each of those already (lib/jobs.mjs, tellEnding).
export function failedOrders(db, now) {
  const rows = db.prepare(
    `SELECT id, kind, api_model, state, error FROM media_jobs
      WHERE state IN ('failed', 'unknown') AND item_id IS NULL AND COALESCE(finished_at, created_at) > ?
      ORDER BY COALESCE(finished_at, created_at) DESC, id DESC`
  ).all(now - FAILED_WINDOW_SEC).filter((r) => !isFiltered(r.error));
  const r = rows[0];
  return {
    count: rows.length,
    ids: rows.slice(0, MAX_IDS).map((x) => x.id),
    last: r ? `${r.kind === 'video' ? 'a video' : 'a picture'} with ${r.api_model}: ${String(r.error ?? 'no reason given').slice(0, 160)}` : null,
  };
}
