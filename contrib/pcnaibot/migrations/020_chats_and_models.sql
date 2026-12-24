-- Saved chats, models the user chooses, and real video editing (owner, 2026-12-23: "it should keep
-- the user sessions", "good models to choose by users, all paid and copilot free", "picture, video
-- and both editing").
--
-- ADDITIVE ONLY. The previous version of the bot runs on this schema unchanged, so a rollback needs
-- no migration: it goes on reading `conversations`, which is left exactly as it stood today.

-- 1. Every chat is kept. 🆕 New chat starts another one; 💬 My chats goes back to an old one.
CREATE TABLE chats (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id     INTEGER NOT NULL,             -- the user (a Telegram private chat id)
  title       TEXT    NULL,                 -- the user's first words in it
  history     TEXT    NOT NULL DEFAULT '[]',-- JSON [{ role, content }], plain strings (lib/chats.mjs)
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX ix_chats_user ON chats (chat_id, updated_at);

-- The conversation each user had goes on as their first saved chat.
INSERT INTO chats (chat_id, title, history, created_at, updated_at)
  SELECT chat_id, NULL, history, updated_at, updated_at FROM conversations;

-- 2. What each user picked. NULL = nothing picked: the free chat model, and the admin's picture model.
ALTER TABLE users ADD COLUMN current_chat  INTEGER NULL;
ALTER TABLE users ADD COLUMN chat_model    TEXT    NULL;
ALTER TABLE users ADD COLUMN picture_model TEXT    NULL;
UPDATE users SET current_chat = (SELECT MAX(id) FROM chats c WHERE c.chat_id = users.chat_id);

-- 3. Changing a clip itself. mode 'edit' keeps its movement and length and changes what is in it;
--    'extend' adds seconds at its end; NULL is a new clip. source_seconds is the length that was
--    priced, which is what the provider bills for the clip that is sent in.
ALTER TABLE proposals ADD COLUMN mode           TEXT NULL CHECK (mode IN ('edit', 'extend'));
ALTER TABLE proposals ADD COLUMN source_seconds REAL NULL;

-- A clip's own length: NULL when it is not known (then it cannot be edited, only remade).
ALTER TABLE items ADD COLUMN seconds REAL NULL;
UPDATE items SET seconds = (SELECT p.seconds FROM proposals p WHERE p.id = items.proposal_id)
  WHERE kind = 'video' AND proposal_id IS NOT NULL;

-- 4. The user chose the language themselves (/language): nothing they paste or quote changes it then.
ALTER TABLE users ADD COLUMN lang_picked INTEGER NOT NULL DEFAULT 0;
