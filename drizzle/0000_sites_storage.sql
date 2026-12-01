CREATE TABLE libraries (
  id TEXT PRIMARY KEY,
  minutes_baseline REAL NOT NULL DEFAULT 0,
  reviewed_baseline INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','member')),
  library_id TEXT NOT NULL UNIQUE REFERENCES libraries(id),
  disabled INTEGER NOT NULL DEFAULT 0,
  credential_version INTEGER NOT NULL DEFAULT 1,
  site_identity TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_owner ON accounts(role) WHERE role='owner';
--> statement-breakpoint
CREATE TABLE account_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX session_account ON account_sessions(account_id);
--> statement-breakpoint
CREATE TABLE account_audit (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE request_limits (key TEXT PRIMARY KEY, start INTEGER NOT NULL, count INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE library_entries (
  library_id TEXT NOT NULL REFERENCES libraries(id),
  kind TEXT NOT NULL CHECK(kind IN ('doc','card','preferences')),
  entry_id TEXT NOT NULL,
  value_path TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(library_id,kind,entry_id)
);
--> statement-breakpoint
CREATE TABLE study_counters (
  library_id TEXT NOT NULL REFERENCES libraries(id),
  device_id TEXT NOT NULL,
  initial_minutes REAL NOT NULL,
  initial_reviewed INTEGER NOT NULL,
  minutes REAL NOT NULL,
  reviewed INTEGER NOT NULL,
  PRIMARY KEY(library_id,device_id)
);
--> statement-breakpoint
CREATE TABLE upload_sessions (
  id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES libraries(id),
  account_version INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  title TEXT NOT NULL,
  manifest_hash TEXT,
  expected_file_count INTEGER,
  file_count INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  ocr_status TEXT NOT NULL DEFAULT 'pending',
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX uploads_library ON upload_sessions(library_id,updated_at,id);
--> statement-breakpoint
CREATE TABLE upload_files (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('page','original')),
  queue_order INTEGER NOT NULL,
  client_id TEXT,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  storage_path TEXT NOT NULL UNIQUE,
  source_info TEXT,
  uploaded_at TEXT,
  multipart_id TEXT,
  ocr_status TEXT NOT NULL DEFAULT 'pending',
  ocr_error TEXT NOT NULL DEFAULT '',
  ocr_stage TEXT NOT NULL DEFAULT 'transcribe',
  result_path TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_id TEXT,
  lease_until INTEGER,
  retry_at INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(session_id,role,queue_order)
);
--> statement-breakpoint
CREATE INDEX file_queue ON upload_files(session_id,role,ocr_status,retry_at,queue_order);
--> statement-breakpoint
CREATE TABLE upload_parts (
  file_id TEXT NOT NULL REFERENCES upload_files(id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL,
  etag TEXT NOT NULL,
  size INTEGER NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY(file_id,part_number)
);
--> statement-breakpoint
CREATE TABLE ai_cache (
  library_id TEXT NOT NULL REFERENCES libraries(id),
  cache_key TEXT NOT NULL,
  result_path TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(library_id,cache_key)
);
--> statement-breakpoint
CREATE TABLE ai_usage (
  id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
