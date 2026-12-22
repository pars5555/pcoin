-- A wPCN payment belongs to whoever can show it is theirs, not to whoever pastes its hash first
-- (2026-12-22).
--
-- Every customer pays the same address on BNB Smart Chain and pastes the transaction hash, and every
-- payment is public on BscScan the moment it is made. The first account to paste a hash got its
-- credit, so a stranger watching the address could take somebody's payment.
--
-- 1. Each user's own five-digit tag (lib/wpcn-tags.mjs), given out once and for ever. A payment is
--    theirs when its amount, in 1e-8 units, ends in it. UNIQUE (tag) is what makes "two users can
--    never share one" a fact and not a hope.
CREATE TABLE wpcn_tags (
  chat_id    INTEGER PRIMARY KEY,
  tag        INTEGER NOT NULL UNIQUE CHECK (tag BETWEEN 1 AND 99999),
  created_at INTEGER NOT NULL
);

-- 2. A pasted hash without its sender's tag is neither credited nor claimed: a person decides
--    (lib/wpcn-review.mjs), and the row that already records the paste says so.
--      untagged_ok  1 = pasted before tags existed: the rule it was pasted under still holds for it
--      review       JSON { why, claimed, logs: [{ log, raw, sender }] }; NULL = nothing to decide
--      review_at    when it was handed to a person
--      alerted_at   when the owner was told; NULL is sent again
--      settled_at   dealt with: credited by hand on admin.pc.am, or to the tag's owner after all
ALTER TABLE wpcn_checks ADD COLUMN untagged_ok INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wpcn_checks ADD COLUMN review      TEXT    NULL;
ALTER TABLE wpcn_checks ADD COLUMN review_at   INTEGER NULL;
ALTER TABLE wpcn_checks ADD COLUMN alerted_at  INTEGER NULL;
ALTER TABLE wpcn_checks ADD COLUMN settled_at  INTEGER NULL;
CREATE INDEX ix_wpcn_checks_review ON wpcn_checks (review_at) WHERE review IS NOT NULL;

-- Every hash pasted before this was paid when no tag could be asked for. Payments already credited
-- (wpcn_claims) are not touched at all.
UPDATE wpcn_checks SET untagged_ok = 1;
