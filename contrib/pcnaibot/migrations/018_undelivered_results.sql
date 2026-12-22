-- A paid picture or video that never arrived must end somewhere (2026-12-22).
--
-- The charge is settled when the result is made; sending it comes after. When the service gave no
-- file and no address, or no expiry, or four sends to Telegram failed, nothing ever looked at the
-- item again: charged, "delivered" in the log, no refund, nobody told. Now it is closed
-- (lib/jobs.mjs, "WHEN A PAID RESULT IS GIVEN UP ON"):
--
--   maybe_sent    tries whose outcome is not known: Telegram may have shown it. Written BEFORE a
--                 send and taken back only by a definite refusal, so a process that dies mid-send
--                 leaves it standing. An item with any of these is never refunded by the bot.
--   outcome       NULL      delivered, or still being tried
--                 refunded  could not be sent; its price is back on the balance
--                 person    may have arrived (or too many refunds in a day): a person decides
--                 legacy    given up on by the code before this migration; see below
--   refund_micro  what went back (ledger key undelivered:<item id>)
--   told_at       the customer has been told; alerted_at: the owner has. NULL is sent again.
ALTER TABLE items ADD COLUMN maybe_sent   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE items ADD COLUMN outcome      TEXT    NULL CHECK (outcome IN ('refunded', 'person', 'legacy'));
ALTER TABLE items ADD COLUMN closed_at    INTEGER NULL;
ALTER TABLE items ADD COLUMN refund_micro INTEGER NULL;
ALTER TABLE items ADD COLUMN told_at      INTEGER NULL;
ALTER TABLE items ADD COLUMN alerted_at   INTEGER NULL;
CREATE INDEX ix_items_closed ON items (closed_at) WHERE outcome IS NOT NULL;

-- Rows from before. The old code did not write down whether a failed send may have arrived, so
-- every try it made counts as "may have".
UPDATE items SET maybe_sent = delivery_attempts
 WHERE delivered_at IS NULL AND kind IN ('image', 'video');
-- An address with no expiry was skipped by the old code; the service keeps a result for 24 h.
UPDATE items SET result_expires_at = created_at + 86400
 WHERE delivered_at IS NULL AND kind IN ('image', 'video') AND result_url IS NOT NULL AND result_expires_at IS NULL;
-- What the old code had already given up on is marked, NOT refunded and NOT announced: nothing says
-- whether it arrived, and a message weeks later helps nobody. A person can list them:
--   SELECT id, chat_id, kind, datetime(created_at, 'unixepoch'), delivery_attempts, summary
--     FROM items WHERE outcome = 'legacy';
UPDATE items SET outcome = 'legacy', closed_at = CAST(strftime('%s', 'now') AS INTEGER)
 WHERE delivered_at IS NULL AND kind IN ('image', 'video')
   AND (delivery_attempts >= 4 OR result_url IS NULL OR result_expires_at <= CAST(strftime('%s', 'now') AS INTEGER));
