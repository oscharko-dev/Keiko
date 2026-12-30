/** V118 of the owner-private UI database. */
export const ASK_HUMAN_SCHEMA_SQL = `
CREATE TABLE ask_human_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
) STRICT;

CREATE TABLE ask_human_runs (
  surface TEXT NOT NULL,
  run_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  record TEXT NOT NULL CHECK (json_valid(record)),
  PRIMARY KEY (surface, run_id)
) STRICT;

CREATE TABLE ask_human_requests (
  sequence INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  surface TEXT NOT NULL,
  run_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  settled INTEGER NOT NULL CHECK (settled IN (0, 1)),
  repeat_digest TEXT NOT NULL,
  record TEXT NOT NULL CHECK (json_valid(record)),
  FOREIGN KEY (surface, run_id) REFERENCES ask_human_runs(surface, run_id) ON DELETE CASCADE
) STRICT;

CREATE UNIQUE INDEX ask_human_one_open ON ask_human_requests (surface, run_id) WHERE settled = 0;
CREATE INDEX ask_human_open ON ask_human_requests (surface, sequence) WHERE settled = 0;
CREATE INDEX ask_human_repeats ON ask_human_requests (surface, run_id, repeat_digest, sequence)
  WHERE settled = 1;

CREATE TABLE ask_human_context (
  request_id TEXT PRIMARY KEY NOT NULL REFERENCES ask_human_requests(id) ON DELETE CASCADE,
  scope_id TEXT NOT NULL
) STRICT;
CREATE INDEX ask_human_window_scope ON ask_human_context (scope_id);

CREATE TABLE ask_human_restart (
    request_id TEXT PRIMARY KEY NOT NULL REFERENCES ask_human_context(request_id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('closed', 'manual', 'saved', 'draft', 'sent')),
    edition TEXT
  ) STRICT;

CREATE TABLE ask_human_workbench (
  request_id TEXT PRIMARY KEY NOT NULL REFERENCES ask_human_context(request_id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  wake_message_id TEXT NOT NULL UNIQUE,
  phase TEXT NOT NULL CHECK (phase IN ('pending', 'stopping', 'parked', 'waking', 'sending', 'delivered', 'ended'))
) STRICT;
CREATE UNIQUE INDEX ask_human_workbench_active ON ask_human_workbench (run_id)
  WHERE phase NOT IN ('delivered', 'ended');
`;
