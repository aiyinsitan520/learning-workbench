ALTER TABLE tasks ADD COLUMN deleted_at INTEGER;
PRAGMA user_version = 6;
