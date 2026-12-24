CREATE TABLE teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  staff TEXT NOT NULL,
  role TEXT UNIQUE,
  category TEXT UNIQUE,
  chat TEXT UNIQUE,
  meeting TEXT UNIQUE,
  personal TEXT UNIQUE,
  voice TEXT UNIQUE,
  slot INTEGER,
  error TEXT,
  retry_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE(guild, name_key),
  UNIQUE(guild, slot),
  CHECK (slot IS NULL OR (role IS NOT NULL AND category IS NOT NULL AND chat IS NOT NULL
         AND meeting IS NOT NULL AND personal IS NOT NULL AND voice IS NOT NULL))
);
CREATE INDEX pending ON teams(guild, retry_at) WHERE slot IS NULL AND error IS NULL;

CREATE TABLE panels (
  guild TEXT NOT NULL,
  page INTEGER NOT NULL,
  channel TEXT NOT NULL,
  message TEXT UNIQUE,
  dirty INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  retry_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(guild, page)
);
CREATE INDEX unpublished ON panels(guild, retry_at) WHERE dirty = 1 AND error IS NULL;

CREATE TABLE leases (guild TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE interactions (id TEXT PRIMARY KEY, created INTEGER NOT NULL);
CREATE INDEX interaction_age ON interactions(created);
