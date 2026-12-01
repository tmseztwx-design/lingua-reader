CREATE TABLE scribe_ai_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  settings TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE scribe_ai_queue_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  resume_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX upload_live_leases ON upload_files(lease_until) WHERE lease_id IS NOT NULL;
