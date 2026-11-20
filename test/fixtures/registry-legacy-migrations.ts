// Test fixture: the registry migrations v1-v13 as they stood before they were squashed into the single
// baseline in src/core/registry/migrations.ts. Only test/registry.test.ts uses them, to prove the baseline
// builds exactly the schema this sequence built. Never extend this list.

export interface LegacyMigration {
  version: number;
  sql: string;
  /** Rebuilds a table other tables reference: runs with foreign keys off. */
  rebuildsReferencedTable?: boolean;
}

const appendOnly = (table: string) => `
CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table}
  BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
  BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;`;

const v1 = `
-- The kill switch and other daemon-wide state: exactly one row.
CREATE TABLE daemon_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  paused      INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  changed_at  TEXT,
  changed_by  TEXT
) STRICT;
INSERT INTO daemon_state (id, paused) VALUES (1, 0);

-- One line of discussion inside a chat (§4 Routing).
CREATE TABLE episodes (
  episode_id        TEXT PRIMARY KEY,
  chat_id           TEXT NOT NULL,
  thread_id         TEXT,
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  summary           TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL,
  last_activity_at  TEXT NOT NULL
) STRICT;
CREATE INDEX episodes_chat ON episodes (chat_id, status);
CREATE UNIQUE INDEX episodes_thread ON episodes (chat_id, thread_id) WHERE thread_id IS NOT NULL;

-- Topics (§5) and their append-only log.
CREATE TABLE topics (
  topic_id     TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  anchor_id    TEXT,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'mitigated', 'resolved')),
  merged_into  TEXT REFERENCES topics (topic_id),
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
) STRICT;
CREATE INDEX topics_anchor ON topics (anchor_id);

CREATE TABLE topic_log (
  entry_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id    TEXT NOT NULL REFERENCES topics (topic_id),
  at          TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('fact', 'decision', 'status', 'note', 'merge')),
  class       TEXT NOT NULL CHECK (class IN ('group_safe', 'owner_only')),
  text        TEXT NOT NULL,
  links       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(links)),
  -- Who made a decision (a person), or the session that wrote the entry.
  author      TEXT NOT NULL,
  session_id  TEXT REFERENCES sessions (session_id)
) STRICT;
CREATE INDEX topic_log_topic ON topic_log (topic_id, entry_id);
${appendOnly("topic_log")}

-- Coding briefs (§10 Handoff to coding), stored with their hash; a changed brief is a new row.
CREATE TABLE briefs (
  brief_id               TEXT PRIMARY KEY,
  hash                   TEXT NOT NULL UNIQUE CHECK (length(hash) = 64),
  goal                   TEXT NOT NULL CHECK (goal IN ('fix', 'reproduce')),
  repo_id                TEXT NOT NULL,
  base                   TEXT NOT NULL,
  evidence               TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence)),
  suspected_location     TEXT,
  scope                  TEXT NOT NULL,
  acceptance_tests       TEXT NOT NULL,
  topic_id               TEXT REFERENCES topics (topic_id),
  drafted_by_session_id  TEXT REFERENCES sessions (session_id),
  supersedes             TEXT REFERENCES briefs (brief_id),
  status                 TEXT NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft', 'pending', 'approved', 'denied', 'superseded')),
  created_at             TEXT NOT NULL,
  approved_at            TEXT
) STRICT;
CREATE TRIGGER briefs_content_fixed BEFORE UPDATE OF
    hash, goal, repo_id, base, evidence, suspected_location, scope, acceptance_tests, topic_id ON briefs
  BEGIN SELECT RAISE(ABORT, 'a brief''s content is fixed; store a new brief'); END;

-- One row per session (§4 Registry and lifecycle); the session card is generated from it (§13).
CREATE TABLE sessions (
  session_id        TEXT PRIMARY KEY,
  chat_id           TEXT NOT NULL,
  episode_id        TEXT NOT NULL REFERENCES episodes (episode_id),
  sdk_session_id    TEXT,
  profile           TEXT NOT NULL CHECK (profile IN ('owner', 'group', 'coding')),
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'idle', 'paused', 'closed')),
  label             TEXT NOT NULL DEFAULT '',
  people            TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(people)),
  topic_id          TEXT REFERENCES topics (topic_id),
  identifiers_seen  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(identifiers_seen)),
  rolling_summary   TEXT NOT NULL DEFAULT '',
  -- The outside-content (integrity) mark and why it was set; it only goes up.
  outside_content   INTEGER NOT NULL DEFAULT 0 CHECK (outside_content IN (0, 1)),
  outside_sources   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(outside_sources)),
  -- Session card facts: the task for this session only, the deployed commit.
  task              TEXT,
  deployed_commit   TEXT,
  -- Coding sessions: the approved brief, the repo, and the worktree and branch fushid created.
  brief_id          TEXT REFERENCES briefs (brief_id),
  repo_id           TEXT,
  worktree_path     TEXT,
  branch            TEXT,
  created_at        TEXT NOT NULL,
  last_activity_at  TEXT NOT NULL,
  CHECK (profile <> 'coding' OR brief_id IS NOT NULL)
) STRICT;
CREATE INDEX sessions_chat ON sessions (chat_id, status);
CREATE INDEX sessions_topic ON sessions (topic_id);
CREATE TRIGGER sessions_outside_content_only_rises BEFORE UPDATE OF outside_content ON sessions
  WHEN OLD.outside_content = 1 AND NEW.outside_content = 0
  BEGIN SELECT RAISE(ABORT, 'the outside-content mark only goes up'); END;
CREATE TRIGGER sessions_profile_fixed BEFORE UPDATE OF profile, chat_id ON sessions
  WHEN NEW.profile IS NOT OLD.profile OR NEW.chat_id IS NOT OLD.chat_id
  BEGIN SELECT RAISE(ABORT, 'a session''s chat and profile are fixed'); END;

-- Inbound events already seen, by the adapter's dedup ID.
CREATE TABLE event_dedup (
  dedup_id     TEXT PRIMARY KEY,
  received_at  TEXT NOT NULL
) STRICT;
CREATE INDEX event_dedup_received ON event_dedup (received_at);

-- Everything FUSHI sends goes through the outbox, at most once per idempotency key.
CREATE TABLE outbox (
  outbox_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key  TEXT NOT NULL UNIQUE,
  chat_id          TEXT NOT NULL,
  session_id       TEXT REFERENCES sessions (session_id),
  kind             TEXT NOT NULL,
  payload          TEXT NOT NULL CHECK (json_valid(payload)),
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'blocked', 'failed')),
  reason           TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  -- The adapter's reference to the posted message, for edits in place.
  sent_ref         TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
) STRICT;
CREATE INDEX outbox_pending ON outbox (status, created_at);

-- Scheduler (§14): follow-ups and timed jobs, and one row per run slot (at most once per job and slot).
CREATE TABLE jobs (
  job_id               TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL CHECK (kind IN ('followup', 'timed')),
  label                TEXT NOT NULL,
  -- A cron expression, or one ISO time for a follow-up.
  schedule             TEXT NOT NULL,
  timezone             TEXT NOT NULL,
  ends_at              TEXT,
  task                 TEXT NOT NULL,
  destination_chat_id  TEXT NOT NULL,
  -- A follow-up resumes this session.
  session_id           TEXT REFERENCES sessions (session_id),
  budget               TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(budget)),
  -- The small structured state record a run starts from.
  state                TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(state)),
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'deleted')),
  next_run_at          TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
) STRICT;
CREATE INDEX jobs_due ON jobs (status, next_run_at);

CREATE TABLE job_runs (
  job_id       TEXT NOT NULL REFERENCES jobs (job_id),
  slot         TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  outcome      TEXT CHECK (outcome IN ('posted', 'silent', 'skipped', 'failed')),
  error        TEXT,
  cost         TEXT CHECK (cost IS NULL OR json_valid(cost)),
  PRIMARY KEY (job_id, slot)
) STRICT;

-- Approvals (§7): the exact recorded action and its hash never change once stored.
CREATE TABLE approvals (
  approval_id      TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('risky_action', 'beyond_group_profile', 'brief')),
  session_id       TEXT NOT NULL REFERENCES sessions (session_id),
  chat_id          TEXT NOT NULL,
  requested_by     TEXT,
  reason           TEXT NOT NULL,
  action           TEXT NOT NULL CHECK (json_valid(action)),
  action_hash      TEXT NOT NULL CHECK (length(action_hash) = 64),
  risk_reasons     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(risk_reasons)),
  outside_content  INTEGER NOT NULL CHECK (outside_content IN (0, 1)),
  brief_id         TEXT REFERENCES briefs (brief_id),
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  requested_at     TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  decided_at       TEXT,
  decided_via      TEXT CHECK (decided_via IN ('console', 'chat', 'timeout')),
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK (kind <> 'brief' OR brief_id IS NOT NULL)
) STRICT;
CREATE INDEX approvals_status ON approvals (status, expires_at);
CREATE TRIGGER approvals_action_fixed BEFORE UPDATE OF
    action, action_hash, session_id, chat_id, kind, brief_id, outside_content ON approvals
  BEGIN SELECT RAISE(ABORT, 'an approval''s recorded action is fixed'); END;
CREATE TRIGGER approvals_decided_once BEFORE UPDATE OF status ON approvals
  WHEN OLD.status <> 'pending'
  BEGIN SELECT RAISE(ABORT, 'an approval is decided once'); END;
CREATE TRIGGER approvals_no_delete BEFORE DELETE ON approvals
  BEGIN SELECT RAISE(ABORT, 'approvals are kept'); END;

-- Every memory write with its diff (§13); undo is a new row.
CREATE TABLE memory_writes (
  write_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at               TEXT NOT NULL,
  -- 'persona', or 'repo:<repo-id>' for FUSHI's repo memory.
  scope            TEXT NOT NULL CHECK (scope = 'persona' OR scope LIKE 'repo:_%'),
  fact_id          TEXT NOT NULL,
  op               TEXT NOT NULL CHECK (op IN ('create', 'update', 'forget')),
  diff             TEXT NOT NULL,
  actor            TEXT NOT NULL,
  session_id       TEXT REFERENCES sessions (session_id),
  owner_confirmed  INTEGER NOT NULL DEFAULT 0 CHECK (owner_confirmed IN (0, 1))
) STRICT;
CREATE INDEX memory_writes_fact ON memory_writes (scope, fact_id, write_id);
${appendOnly("memory_writes")}

-- Console protocol events (§16): seq rises per daemon and survives restarts; the last
-- EVENT_RETENTION rows are kept for sinceSeq replay (AUTOINCREMENT never reuses a pruned seq).
CREATE TABLE protocol_events (
  seq    INTEGER PRIMARY KEY AUTOINCREMENT,
  at     TEXT NOT NULL,
  event  TEXT NOT NULL,
  data   TEXT NOT NULL CHECK (json_valid(data))
) STRICT;

-- Audit log of every decision (§6): append-only; refs never hold secret values.
CREATE TABLE audit (
  audit_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  actor     TEXT NOT NULL,
  kind      TEXT NOT NULL,
  decision  TEXT NOT NULL,
  reason    TEXT,
  refs      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(refs))
) STRICT;
CREATE INDEX audit_kind_at ON audit (kind, at);
${appendOnly("audit")}
`;

// T2: the kill switch and the per-session stop are full stops; idempotency keys and their HMAC key
// persist; approvals gain the memory_write kind and a resolved reason; messages for a busy or stopped
// session are queued durably.
const v2 = `
-- The kill switch stops everything (sessions, sends, job runs); the flag is "stopped".
ALTER TABLE daemon_state RENAME COLUMN paused TO stopped;
-- Key of the keyed hash over idempotent requests; generated once by fushid, never shown.
ALTER TABLE daemon_state ADD COLUMN fingerprint_key BLOB
  CHECK (fingerprint_key IS NULL OR length(fingerprint_key) = 32);

-- Console idempotency keys (§16), kept 24 h: the keyed hash of method and params and the final outcome.
CREATE TABLE idempotency_keys (
  idempotency_key  TEXT PRIMARY KEY,
  fingerprint      TEXT NOT NULL CHECK (length(fingerprint) = 64),
  method           TEXT NOT NULL,
  outcome          TEXT NOT NULL CHECK (json_valid(outcome)),
  created_at       TEXT NOT NULL
) STRICT;
CREATE INDEX idempotency_keys_created ON idempotency_keys (created_at);

-- Sessions, rebuilt for the per-session full stop (§14 Stopping): status 'paused' becomes 'stopped'.
-- Other tables reference sessions, so this migration runs with foreign keys off and checks them at the end.
CREATE TABLE sessions_v2 (
  session_id        TEXT PRIMARY KEY,
  chat_id           TEXT NOT NULL,
  episode_id        TEXT NOT NULL REFERENCES episodes (episode_id),
  sdk_session_id    TEXT,
  profile           TEXT NOT NULL CHECK (profile IN ('owner', 'group', 'coding')),
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'idle', 'stopped', 'closed')),
  label             TEXT NOT NULL DEFAULT '',
  people            TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(people)),
  topic_id          TEXT REFERENCES topics (topic_id),
  identifiers_seen  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(identifiers_seen)),
  rolling_summary   TEXT NOT NULL DEFAULT '',
  -- The outside-content (integrity) mark and why it was set; it only goes up.
  outside_content   INTEGER NOT NULL DEFAULT 0 CHECK (outside_content IN (0, 1)),
  outside_sources   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(outside_sources)),
  -- Session card facts: the task for this session only, the deployed commit.
  task              TEXT,
  deployed_commit   TEXT,
  -- Coding sessions: the approved brief, the repo, and the worktree and branch fushid created.
  brief_id          TEXT REFERENCES briefs (brief_id),
  repo_id           TEXT,
  worktree_path     TEXT,
  branch            TEXT,
  created_at        TEXT NOT NULL,
  last_activity_at  TEXT NOT NULL,
  CHECK (profile <> 'coding' OR brief_id IS NOT NULL)
) STRICT;
INSERT INTO sessions_v2 (session_id, chat_id, episode_id, sdk_session_id, profile, status, label, people, topic_id,
    identifiers_seen, rolling_summary, outside_content, outside_sources, task, deployed_commit, brief_id,
    repo_id, worktree_path, branch, created_at, last_activity_at)
  SELECT session_id, chat_id, episode_id, sdk_session_id, profile,
    CASE status WHEN 'paused' THEN 'stopped' ELSE status END, label, people, topic_id,
    identifiers_seen, rolling_summary, outside_content, outside_sources, task, deployed_commit, brief_id,
    repo_id, worktree_path, branch, created_at, last_activity_at
  FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_v2 RENAME TO sessions;
CREATE INDEX sessions_chat ON sessions (chat_id, status);
CREATE INDEX sessions_topic ON sessions (topic_id);
CREATE TRIGGER sessions_outside_content_only_rises BEFORE UPDATE OF outside_content ON sessions
  WHEN OLD.outside_content = 1 AND NEW.outside_content = 0
  BEGIN SELECT RAISE(ABORT, 'the outside-content mark only goes up'); END;
CREATE TRIGGER sessions_profile_fixed BEFORE UPDATE OF profile, chat_id ON sessions
  WHEN NEW.profile IS NOT OLD.profile OR NEW.chat_id IS NOT OLD.chat_id
  BEGIN SELECT RAISE(ABORT, 'a session''s chat and profile are fixed'); END;

-- Approvals, rebuilt for the memory_write kind (a remember that needs the owner, §13) and resolved_reason.
-- A memory_write's recorded action names the target memory and fact and holds the exact text.
CREATE TABLE approvals_v2 (
  approval_id      TEXT PRIMARY KEY,
  kind             TEXT NOT NULL
                     CHECK (kind IN ('risky_action', 'beyond_group_profile', 'brief', 'memory_write')),
  session_id       TEXT NOT NULL REFERENCES sessions (session_id),
  chat_id          TEXT NOT NULL,
  requested_by     TEXT,
  reason           TEXT NOT NULL,
  action           TEXT NOT NULL CHECK (json_valid(action)),
  action_hash      TEXT NOT NULL CHECK (length(action_hash) = 64),
  risk_reasons     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(risk_reasons)),
  outside_content  INTEGER NOT NULL CHECK (outside_content IN (0, 1)),
  brief_id         TEXT REFERENCES briefs (brief_id),
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  requested_at     TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  decided_at       TEXT,
  decided_via      TEXT CHECK (decided_via IN ('console', 'chat', 'timeout')),
  resolved_reason  TEXT,
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK (kind <> 'brief' OR brief_id IS NOT NULL),
  CHECK (kind <> 'memory_write' OR coalesce(
    json_type(action, '$.text') = 'text'
    AND json_type(action, '$.factId') = 'text'
    AND (json_extract(action, '$.scope') = 'persona' OR json_extract(action, '$.scope') LIKE 'repo:_%'), 0))
) STRICT;
INSERT INTO approvals_v2 (approval_id, kind, session_id, chat_id, requested_by, reason, action, action_hash,
    risk_reasons, outside_content, brief_id, status, requested_at, expires_at, decided_at, decided_via)
  SELECT approval_id, kind, session_id, chat_id, requested_by, reason, action, action_hash,
    risk_reasons, outside_content, brief_id, status, requested_at, expires_at, decided_at, decided_via
  FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v2 RENAME TO approvals;
CREATE INDEX approvals_status ON approvals (status, expires_at);
CREATE TRIGGER approvals_action_fixed BEFORE UPDATE OF
    action, action_hash, session_id, chat_id, kind, brief_id, outside_content ON approvals
  BEGIN SELECT RAISE(ABORT, 'an approval''s recorded action is fixed'); END;
CREATE TRIGGER approvals_decided_once BEFORE UPDATE OF status ON approvals
  WHEN OLD.status <> 'pending'
  BEGIN SELECT RAISE(ABORT, 'an approval is decided once'); END;
CREATE TRIGGER approvals_no_delete BEFORE DELETE ON approvals
  BEGIN SELECT RAISE(ABORT, 'approvals are kept'); END;

-- The durable inbound queue: messages for a busy or stopped session, or any message that arrived while
-- FUSHI was stopped, in arrival order, one row per inbound event (the adapter's dedup ID). T6/T7 deliver
-- busy and stopped-session ones; at a start the arrived-while-stopped ones are numbered into one open list and the
-- owner picks which to handle (T18); the rest are skipped, also when the list stays unanswered 24 h.
CREATE TABLE inbound_queue (
  queue_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_id         TEXT NOT NULL UNIQUE,
  chat_id          TEXT NOT NULL,
  episode_id       TEXT REFERENCES episodes (episode_id),
  session_id       TEXT REFERENCES sessions (session_id),
  sender           TEXT NOT NULL,
  text             TEXT NOT NULL,
  payload          TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  reason           TEXT NOT NULL CHECK (reason IN ('busy', 'session_stopped', 'arrived_while_stopped')),
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'handled', 'skipped', 'dropped')),
  received_at      TEXT NOT NULL,
  -- Number in the open arrived-while-stopped list, and when that list was opened.
  list_number      INTEGER CHECK (list_number IS NULL OR list_number >= 1),
  listed_at        TEXT,
  resolved_at      TEXT,
  CHECK ((status = 'queued') = (resolved_at IS NULL)),
  CHECK ((list_number IS NULL) = (listed_at IS NULL)),
  CHECK (list_number IS NULL OR reason = 'arrived_while_stopped')
) STRICT;
CREATE INDEX inbound_queue_status ON inbound_queue (status, reason, queue_id);
CREATE UNIQUE INDEX inbound_queue_open_list ON inbound_queue (list_number)
  WHERE status = 'queued' AND list_number IS NOT NULL;
`;

// T5: the chat adapter's registry: FUSHI's own sent messages (for edits, reply targets and ratings), the
// sticker library with where and when each sticker was seen, and the one-time tokens behind card buttons.
const v3 = `
-- FUSHI's own messages, by internal message ID: only these can be edited, and reactions on them are ratings.
CREATE TABLE own_messages (
  message_id  TEXT PRIMARY KEY,
  chat_id     TEXT NOT NULL,
  form        TEXT NOT NULL
                CHECK (form IN ('text', 'status', 'details', 'approval', 'setup', 'check', 'sticker')),
  sent_at     TEXT NOT NULL
) STRICT;
CREATE INDEX own_messages_sent ON own_messages (sent_at);

-- The sticker library (§4 Message forms): the adapter can send only stickers it holds a reference for.
-- Labels are data, never instructions.
CREATE TABLE stickers (
  sticker_id     TEXT PRIMARY KEY,
  label          TEXT NOT NULL DEFAULT '',
  source         TEXT NOT NULL CHECK (source IN ('seen', 'owner')),
  first_seen_at  TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  times_seen     INTEGER NOT NULL DEFAULT 0 CHECK (times_seen >= 0)
) STRICT;

-- Where and when each sticker was seen: one row per message that carried it.
CREATE TABLE sticker_sightings (
  sighting_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  sticker_id   TEXT NOT NULL REFERENCES stickers (sticker_id),
  chat_id      TEXT NOT NULL,
  message_id   TEXT NOT NULL UNIQUE,
  sender       TEXT NOT NULL,
  seen_at      TEXT NOT NULL
) STRICT;
CREATE INDEX sticker_sightings_sticker ON sticker_sightings (sticker_id, seen_at);

-- One token per card with buttons that fushid sent: a click counts only if its nonce, purpose, reference,
-- hash and choice match a token here, unused and unexpired, from the chat (and message) it was sent to.
CREATE TABLE card_tokens (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL CHECK (purpose IN ('approval', 'stop', 'setup', 'check')),
  ref_id       TEXT NOT NULL,
  hash         TEXT NOT NULL CHECK (length(hash) = 64),
  choices      TEXT NOT NULL CHECK (json_valid(choices) AND json_type(choices) = 'array'),
  chat_id      TEXT NOT NULL,
  message_id   TEXT,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT,
  used_by      TEXT,
  used_choice  TEXT,
  CHECK ((used_at IS NULL) = (used_by IS NULL) AND (used_at IS NULL) = (used_choice IS NULL))
) STRICT;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// T5: messages missed while fushid was down. Lark doesn't redeliver them, so at start fushid reads each
// served chat's history since the last message it handled there (the chat cursor) and queues what it finds
// as `arrived_while_down`, never answered on its own. The inbound queue is rebuilt for the new reason and an
// alert flag: the arrived-while-away list (stopped or down) numbers alerts first. Nothing references it.
const v4 = `
-- The last message fushid handled in each chat it serves, by the platform's send time: the history read at
-- start begins here (capped by the look-back). It only moves forward.
CREATE TABLE chat_cursors (
  chat_id          TEXT PRIMARY KEY,
  chat_kind        TEXT NOT NULL CHECK (chat_kind IN ('dm', 'group')),
  last_message_id  TEXT NOT NULL,
  last_message_at  TEXT NOT NULL,
  updated_at       TEXT NOT NULL
) STRICT;

CREATE TABLE inbound_queue_v4 (
  queue_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_id         TEXT NOT NULL UNIQUE,
  chat_id          TEXT NOT NULL,
  episode_id       TEXT REFERENCES episodes (episode_id),
  session_id       TEXT REFERENCES sessions (session_id),
  sender           TEXT NOT NULL,
  text             TEXT NOT NULL,
  payload          TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  reason           TEXT NOT NULL
                     CHECK (reason IN ('busy', 'session_stopped', 'arrived_while_stopped', 'arrived_while_down')),
  -- From an allowlisted alert source: listed first in the arrived-while-away list.
  alert            INTEGER NOT NULL DEFAULT 0 CHECK (alert IN (0, 1)),
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'handled', 'skipped', 'dropped')),
  received_at      TEXT NOT NULL,
  -- Number in the open arrived-while-away list, and when that list was opened.
  list_number      INTEGER CHECK (list_number IS NULL OR list_number >= 1),
  listed_at        TEXT,
  resolved_at      TEXT,
  CHECK ((status = 'queued') = (resolved_at IS NULL)),
  CHECK ((list_number IS NULL) = (listed_at IS NULL)),
  CHECK (list_number IS NULL OR reason IN ('arrived_while_stopped', 'arrived_while_down'))
) STRICT;
INSERT INTO inbound_queue_v4 (queue_id, dedup_id, chat_id, episode_id, session_id, sender, text, payload, reason,
    status, received_at, list_number, listed_at, resolved_at)
  SELECT queue_id, dedup_id, chat_id, episode_id, session_id, sender, text, payload, reason,
    status, received_at, list_number, listed_at, resolved_at
  FROM inbound_queue;
DROP TABLE inbound_queue;
ALTER TABLE inbound_queue_v4 RENAME TO inbound_queue;
CREATE INDEX inbound_queue_status ON inbound_queue (status, reason, queue_id);
CREATE UNIQUE INDEX inbound_queue_open_list ON inbound_queue (list_number)
  WHERE status = 'queued' AND list_number IS NOT NULL;
`;

// T5: the controls card. fushid keeps one card in the owner's DM, pinned and edited in place, with FUSHI's
// state and a Stop or Start button (it replaces the bot menu: nobody else sees the buttons). Its message is
// recorded here; card tokens and FUSHI's own messages gain the `controls` purpose and form. The two tables
// are rebuilt for their CHECKs (nothing references them).
const v5 = `
CREATE TABLE controls_card (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  -- The owner the card went to, its DM and the card's message.
  person_id   TEXT NOT NULL,
  chat_id     TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  posted_at   TEXT NOT NULL,
  -- 1 once the platform pinned it.
  pinned      INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  -- What the card shows now, so an unchanged state isn't edited again.
  shown       TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL
) STRICT;

CREATE TABLE own_messages_v5 (
  message_id  TEXT PRIMARY KEY,
  chat_id     TEXT NOT NULL,
  form        TEXT NOT NULL
                CHECK (form IN ('text', 'status', 'details', 'approval', 'setup', 'check', 'controls', 'sticker')),
  sent_at     TEXT NOT NULL
) STRICT;
INSERT INTO own_messages_v5 SELECT message_id, chat_id, form, sent_at FROM own_messages;
DROP TABLE own_messages;
ALTER TABLE own_messages_v5 RENAME TO own_messages;
CREATE INDEX own_messages_sent ON own_messages (sent_at);

CREATE TABLE card_tokens_v5 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls')),
  ref_id       TEXT NOT NULL,
  hash         TEXT NOT NULL CHECK (length(hash) = 64),
  choices      TEXT NOT NULL CHECK (json_valid(choices) AND json_type(choices) = 'array'),
  chat_id      TEXT NOT NULL,
  message_id   TEXT,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT,
  used_by      TEXT,
  used_choice  TEXT,
  CHECK ((used_at IS NULL) = (used_by IS NULL) AND (used_at IS NULL) = (used_choice IS NULL))
) STRICT;
INSERT INTO card_tokens_v5 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
    expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v5 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// T5: the controls card goes to the owner's DM's top notice first and is pinned only where the platform
// refuses that; `placement` records which one holds it (`none` until placed: a card recorded before this
// migration is placed again at the next connection, top notice first).
const v6 = `
ALTER TABLE controls_card ADD COLUMN placement TEXT NOT NULL DEFAULT 'none'
  CHECK (placement IN ('none', 'top_notice', 'pin'));
`;

// T7: Agent SDK sessions. A session row gains its turn, who stopped it and when, the Claude Code process
// group (killed at the next start if fushid died with it), the model, the working folder the SDK session
// was started in (a resume needs the same one), the context dial and when it closed. The transcript keeps
// every complete entry for `sessions.show` beyond the event window.
const v7 = `
ALTER TABLE sessions ADD COLUMN turn TEXT NOT NULL DEFAULT 'idle'
  CHECK (turn IN ('idle', 'thinking', 'waiting_approval', 'finished'));
ALTER TABLE sessions ADD COLUMN stopped_at TEXT;
ALTER TABLE sessions ADD COLUMN stopped_by TEXT;
ALTER TABLE sessions ADD COLUMN cli_pgid INTEGER CHECK (cli_pgid IS NULL OR cli_pgid > 1);
ALTER TABLE sessions ADD COLUMN cli_started_at TEXT;
ALTER TABLE sessions ADD COLUMN model TEXT;
ALTER TABLE sessions ADD COLUMN cwd TEXT;
ALTER TABLE sessions ADD COLUMN dial TEXT CHECK (dial IS NULL OR dial IN ('relaxed', 'light', 'serious'));
ALTER TABLE sessions ADD COLUMN closed_at TEXT;
CREATE INDEX sessions_activity ON sessions (last_activity_at, session_id);
CREATE INDEX sessions_episode ON sessions (episode_id, status);

-- One row per complete transcript entry (a user turn, an assistant reply, a tool call with its result).
CREATE TABLE transcript (
  entry_id    TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions (session_id),
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  role        TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  name        TEXT,
  text        TEXT NOT NULL,
  truncated   INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
  at          TEXT NOT NULL,
  UNIQUE (session_id, seq)
) STRICT;
`;

// Routing inside a chat (T6, walkthrough §3 "Registry"). Episodes get a label for asks, an origin, the
// message that opened them, the topic they started from and who closed them. Anchors (exact IDs), the people
// active in each episode, every message in a served chat (FUSHI's and people's, for reply chains and quoted
// text), pending asks (held message, candidates) and one row per routing decision (audit, corrections).
// Topics gain the long-running flag, a summary and the chats they are linked to. Everything is per chat:
// no lookup here crosses chats.
const v8 = `
ALTER TABLE episodes ADD COLUMN label TEXT NOT NULL DEFAULT '';
ALTER TABLE episodes ADD COLUMN origin TEXT NOT NULL DEFAULT 'message'
  CHECK (origin IN ('message', 'alert', 'coding', 'job'));
ALTER TABLE episodes ADD COLUMN root_message_id TEXT;
ALTER TABLE episodes ADD COLUMN topic_id TEXT REFERENCES topics (topic_id);
ALTER TABLE episodes ADD COLUMN closed_at TEXT;
ALTER TABLE episodes ADD COLUMN closed_by TEXT;
CREATE INDEX episodes_recent ON episodes (chat_id, status, last_activity_at);

CREATE TABLE episode_anchors (
  episode_id     TEXT NOT NULL REFERENCES episodes (episode_id),
  chat_id        TEXT NOT NULL,
  anchor         TEXT NOT NULL,
  kind           TEXT NOT NULL,
  first_seen_at  TEXT NOT NULL,
  PRIMARY KEY (episode_id, anchor)
) STRICT;
CREATE INDEX episode_anchors_chat ON episode_anchors (chat_id, anchor);

CREATE TABLE episode_people (
  episode_id  TEXT NOT NULL REFERENCES episodes (episode_id),
  person_id   TEXT NOT NULL,
  last_at     TEXT NOT NULL,
  PRIMARY KEY (episode_id, person_id)
) STRICT;
CREATE INDEX episode_people_person ON episode_people (person_id, last_at);

CREATE TABLE chat_messages (
  chat_id     TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  episode_id  TEXT REFERENCES episodes (episode_id),
  sender      TEXT NOT NULL,
  from_fushi  INTEGER NOT NULL DEFAULT 0 CHECK (from_fushi IN (0, 1)),
  sent_at     TEXT NOT NULL,
  thread_id   TEXT,
  parent_id   TEXT,
  root_id     TEXT,
  text        TEXT NOT NULL DEFAULT '' CHECK (length(text) <= 4096),
  PRIMARY KEY (chat_id, message_id)
) STRICT;
CREATE INDEX chat_messages_episode ON chat_messages (episode_id, sent_at);
CREATE INDEX chat_messages_sent ON chat_messages (sent_at);

CREATE TABLE route_asks (
  ask_id          TEXT PRIMARY KEY,
  chat_id         TEXT NOT NULL,
  asker           TEXT NOT NULL,
  -- The held message(s), as composed turns, and the candidates named in the question.
  held            TEXT NOT NULL CHECK (json_valid(held)),
  candidates      TEXT NOT NULL CHECK (json_valid(candidates)),
  question        TEXT NOT NULL,
  ask_message_id  TEXT,
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'expired')),
  episode_id      TEXT REFERENCES episodes (episode_id),
  resolved_at     TEXT,
  CHECK ((status = 'open') = (resolved_at IS NULL))
) STRICT;
CREATE INDEX route_asks_open ON route_asks (chat_id, asker, status);

CREATE TABLE routing_decisions (
  decision_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_id        TEXT NOT NULL,
  chat_id         TEXT NOT NULL,
  message_id      TEXT,
  sender          TEXT NOT NULL,
  episode_id      TEXT REFERENCES episodes (episode_id),
  method          TEXT NOT NULL,
  candidates      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(candidates)),
  model_ms        INTEGER,
  -- The composed turn that was routed, so a correction can deliver it again elsewhere.
  turn            TEXT CHECK (turn IS NULL OR json_valid(turn)),
  corrected_from  TEXT,
  at              TEXT NOT NULL
) STRICT;
CREATE INDEX routing_decisions_sender ON routing_decisions (chat_id, sender, decision_id);
CREATE INDEX routing_decisions_episode ON routing_decisions (episode_id, decision_id);
CREATE INDEX routing_decisions_at ON routing_decisions (at);

ALTER TABLE topics ADD COLUMN long_running INTEGER NOT NULL DEFAULT 0 CHECK (long_running IN (0, 1));
ALTER TABLE topics ADD COLUMN summary TEXT NOT NULL DEFAULT '';
ALTER TABLE topics ADD COLUMN last_active_at TEXT;
CREATE TABLE topic_chats (
  topic_id   TEXT NOT NULL REFERENCES topics (topic_id),
  chat_id    TEXT NOT NULL,
  linked_at  TEXT NOT NULL,
  PRIMARY KEY (topic_id, chat_id)
) STRICT;
CREATE INDEX topic_chats_chat ON topic_chats (chat_id);
`;

// The reply path and outbox (T9, walkthrough replies.md §3). The v1 outbox was never written to: it is
// recreated with the origin (a session, fushid itself, or fushid's own owner-DM notices, which a stop
// doesn't drop), the episode, the exact target, the posted message's chat and its edit count, and the
// statuses `sending` (claimed: the adapter call started) and `dropped` (a stop, a kill, staleness).
// `session_reads` holds hashes of the lines a session read, for the overlap check across a resume.
const v9 = `
DROP TABLE outbox;
CREATE TABLE outbox (
  outbox_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key  TEXT NOT NULL UNIQUE,
  origin           TEXT NOT NULL CHECK (origin IN ('session', 'fushid', 'owner_notice')),
  chat_id          TEXT NOT NULL,
  target           TEXT NOT NULL CHECK (json_valid(target)),
  session_id       TEXT REFERENCES sessions (session_id),
  episode_id       TEXT,
  kind             TEXT NOT NULL,
  payload          TEXT NOT NULL CHECK (json_valid(payload)),
  status           TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'blocked', 'failed', 'dropped')),
  reason           TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  sent_ref         TEXT,
  sent_chat        TEXT,
  edits            INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
) STRICT;
CREATE INDEX outbox_waiting ON outbox (status, created_at);
CREATE INDEX outbox_session ON outbox (session_id, status);
CREATE INDEX outbox_sent_ref ON outbox (sent_chat, sent_ref);
CREATE INDEX outbox_episode ON outbox (episode_id, outbox_id);

CREATE TABLE session_reads (
  session_id  TEXT NOT NULL REFERENCES sessions (session_id),
  line_hash   TEXT NOT NULL,
  PRIMARY KEY (session_id, line_hash)
) STRICT, WITHOUT ROWID;
`;

// FUSHI's `ack` reaction ("seen, working on it") comes off when the turn that handles the message ends
// (finished, failed, stopped, killed) and at the kill switch. Its outbox row keeps the platform's reaction ID
// and where taking it off stands: `wanted` (the turn ended; an ack still being sent comes off once it is),
// `removing`, `done`, `failed` (logged and audited once, never retried) or `none` (no reaction to remove).
const v10 = `
ALTER TABLE outbox ADD COLUMN reaction_id TEXT;
ALTER TABLE outbox ADD COLUMN unreact TEXT
  CHECK (unreact IS NULL OR unreact IN ('wanted', 'removing', 'done', 'failed', 'none'));
CREATE INDEX outbox_acks ON outbox (chat_id, unreact) WHERE kind = 'ack';
`;

// A `post_only` group takes a send only when it answers the owner's explicit instruction (`post_to_group`,
// or a reply to the owner's own message): the row says so, so a resend after a restart passes the same
// pre-send check.
const v11 = `
ALTER TABLE outbox ADD COLUMN owner_instructed INTEGER NOT NULL DEFAULT 0 CHECK (owner_instructed IN (0, 1));
`;

// Casual chat (T6, owner feedback 2026-11-12): an episode is `work` (labelled, summarised, a routing
// candidate) or `chat` (the chat's lightweight chat episode: no label or summary refresh, never a
// candidate, closed after 30 min idle). A chat episode that turns into work is promoted to `work`.
const v12 = `
ALTER TABLE episodes ADD COLUMN kind TEXT NOT NULL DEFAULT 'work' CHECK (kind IN ('work', 'chat'));
CREATE INDEX episodes_kind ON episodes (chat_id, kind, status);
`;

// T7 host access: a session's sandboxed command refused for a host outside the allowlist becomes a card in
// the owner's DM (`host` card tokens) and a request row here: the host, the session, the sanitised tool it
// came from, and the owner's decision (allowed for every session, for this session only, or denied). The
// newest row per host rate-limits the cards; `allowed_session` rows are that session's extra hosts.
// card_tokens is rebuilt for its purpose CHECK (nothing references it).
const v13 = `
CREATE TABLE host_requests (
  request_id  TEXT PRIMARY KEY,
  host        TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  source      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  chat_id     TEXT,
  message_id  TEXT,
  status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'allowed_all', 'allowed_session', 'denied')),
  decided_at  TEXT,
  decided_by  TEXT,
  CHECK ((status = 'pending') = (decided_at IS NULL))
) STRICT;
CREATE INDEX host_requests_host ON host_requests (host, created_at);
CREATE INDEX host_requests_session ON host_requests (session_id, status);

CREATE TABLE card_tokens_v13 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host')),
  ref_id       TEXT NOT NULL,
  hash         TEXT NOT NULL CHECK (length(hash) = 64),
  choices      TEXT NOT NULL CHECK (json_valid(choices) AND json_type(choices) = 'array'),
  chat_id      TEXT NOT NULL,
  message_id   TEXT,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT,
  used_by      TEXT,
  used_choice  TEXT,
  CHECK ((used_at IS NULL) = (used_by IS NULL) AND (used_at IS NULL) = (used_choice IS NULL))
) STRICT;
INSERT INTO card_tokens_v13 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
    expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v13 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

export const LEGACY_MIGRATIONS: readonly LegacyMigration[] = [
  { version: 1, sql: v1 },
  { version: 2, sql: v2, rebuildsReferencedTable: true },
  { version: 3, sql: v3 },
  { version: 4, sql: v4 },
  { version: 5, sql: v5 },
  { version: 6, sql: v6 },
  { version: 7, sql: v7 },
  { version: 8, sql: v8 },
  { version: 9, sql: v9 },
  { version: 10, sql: v10 },
  { version: 11, sql: v11 },
  { version: 12, sql: v12 },
  { version: 13, sql: v13 },
];
