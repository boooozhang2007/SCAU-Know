CREATE TABLE IF NOT EXISTS guestbook_messages (
  id TEXT PRIMARY KEY,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'working', 'done')),
  reply TEXT,
  replied_at TEXT,
  visible INTEGER NOT NULL DEFAULT 1,
  ip_hash TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guestbook_visible_created
  ON guestbook_messages (visible, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_guestbook_ip_created
  ON guestbook_messages (ip_hash, created_at DESC);
