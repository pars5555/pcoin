-- Canonical Gmail identity for market.pc.am accounts and per-account caps.
--
-- Gmail treats @gmail.com and @googlemail.com as the same domain and ignores
-- dots and '+tag' suffixes in the local part. Without canonicalization, one
-- Gmail inbox can register unlimited accounts to bypass per-account buy/sell
-- caps on market.pc.am or self-refer on exchange.pc.am.
--
-- Non-Gmail domains keep their local part (including dots) intact.
--
-- Apply as root BEFORE restarting pcoin-market with the updated code:
--   mysql pcoin_market < /opt/pcoin-market/canonical-email.sql
-- Safe to run twice.
--
-- Legacy preservation:
--   `users.canonical_email` is populated for EVERY row (indexed, non-unique) so
--   lookups and per-account cap aggregation see the entire inbox cluster.
--   `users.canonical_email_unique` has a UNIQUE index. For any pre-existing
--   alias cluster (such as internal email-verification test rows), the oldest
--   row holds `canonical_email_unique` and secondary legacy rows stay NULL so
--   no existing account is deleted or broken, while MariaDB's UNIQUE index
--   atomically blocks every new alias registration even under concurrency.
--   Byte-exact utf8mb4_bin collation prevents accent/control-char folding.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS canonical_email VARCHAR(190) COLLATE utf8mb4_bin NULL,
  ADD COLUMN IF NOT EXISTS canonical_email_unique VARCHAR(190) COLLATE utf8mb4_bin NULL;

UPDATE users
SET canonical_email = CASE
  WHEN SUBSTRING_INDEX(LOWER(TRIM(email)), '@', -1) IN ('gmail.com', 'googlemail.com')
  THEN CONCAT(
    REPLACE(
      SUBSTRING_INDEX(SUBSTRING_INDEX(LOWER(TRIM(email)), '@', 1), '+', 1),
      '.', ''
    ),
    '@gmail.com'
  )
  ELSE LOWER(TRIM(email))
END
WHERE canonical_email IS NULL;

UPDATE users u
JOIN (
  SELECT email, canonical_email,
         ROW_NUMBER() OVER (PARTITION BY canonical_email ORDER BY created_at ASC, email ASC) AS rn
  FROM users
  WHERE canonical_email IS NOT NULL
) ranked ON ranked.email = u.email
LEFT JOIN (
  SELECT DISTINCT canonical_email_unique AS claimed
  FROM users
  WHERE canonical_email_unique IS NOT NULL
) held ON held.claimed = ranked.canonical_email
SET u.canonical_email_unique = ranked.canonical_email
WHERE ranked.rn = 1
  AND u.canonical_email_unique IS NULL
  AND held.claimed IS NULL;

CREATE INDEX IF NOT EXISTS idx_users_canonical_email ON users (canonical_email);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_canonical_email ON users (canonical_email_unique);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS canonical_email VARCHAR(190) COLLATE utf8mb4_bin NULL;

UPDATE orders
SET canonical_email = CASE
  WHEN SUBSTRING_INDEX(LOWER(TRIM(email)), '@', -1) IN ('gmail.com', 'googlemail.com')
  THEN CONCAT(
    REPLACE(
      SUBSTRING_INDEX(SUBSTRING_INDEX(LOWER(TRIM(email)), '@', 1), '+', 1),
      '.', ''
    ),
    '@gmail.com'
  )
  ELSE LOWER(TRIM(email))
END
WHERE canonical_email IS NULL;

CREATE INDEX IF NOT EXISTS idx_orders_canonical_email ON orders (canonical_email, created_at);

ALTER TABLE sells
  ADD COLUMN IF NOT EXISTS canonical_email VARCHAR(190) COLLATE utf8mb4_bin NULL;

UPDATE sells
SET canonical_email = CASE
  WHEN SUBSTRING_INDEX(LOWER(TRIM(email)), '@', -1) IN ('gmail.com', 'googlemail.com')
  THEN CONCAT(
    REPLACE(
      SUBSTRING_INDEX(SUBSTRING_INDEX(LOWER(TRIM(email)), '@', 1), '+', 1),
      '.', ''
    ),
    '@gmail.com'
  )
  ELSE LOWER(TRIM(email))
END
WHERE canonical_email IS NULL;

CREATE INDEX IF NOT EXISTS idx_sells_canonical_email_day ON sells (canonical_email, created_at);
