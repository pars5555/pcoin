-- "Delete my data" (/privacy, owner 2026-12-24): the pictures and videos of a user who pressed it.
--
-- The rows stay, because the books count them; what they were asked for and how to find them again is
-- emptied (lib/chats.mjs forgetUser), and from then on they are nobody's (lib/studio.mjs ownItem).
-- ADDITIVE: the version before runs on this schema unchanged.
ALTER TABLE items ADD COLUMN forgotten_at INTEGER NULL;
