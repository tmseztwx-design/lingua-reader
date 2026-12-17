CREATE TABLE IF NOT EXISTS layout_cases (
  file_id TEXT PRIMARY KEY REFERENCES upload_files(id) ON DELETE CASCADE,
  library_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  issue TEXT NOT NULL,
  version INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  observed_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS layout_cases_library ON layout_cases(library_id,observed_at);
