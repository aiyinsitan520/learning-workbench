CREATE TABLE task_categories (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 12),
    color TEXT NOT NULL CHECK (color IN ('c1','c2','c3','c4','c5','c6')),
    position INTEGER NOT NULL,
    quadrant INTEGER CHECK (quadrant IN (1,2,3,4)),
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
CREATE UNIQUE INDEX task_categories_quadrant ON task_categories(quadrant) WHERE quadrant IS NOT NULL;

ALTER TABLE tasks ADD COLUMN category_id TEXT REFERENCES task_categories(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN sort_order REAL;

INSERT INTO task_categories (id, name, color, position, quadrant) VALUES
    ('q1', '重要且紧急', 'c1', 0, 1),
    ('q2', '重要不紧急', 'c2', 1, 2),
    ('q3', '紧急不重要', 'c3', 2, 3),
    ('q4', '不重要不紧急', 'c4', 3, 4);

PRAGMA user_version = 7;
