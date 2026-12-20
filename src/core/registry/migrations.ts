// Registry schema (T3), as versioned migrations: migration N moves `PRAGMA user_version` from N-1 to N.
// Migration 1 is the baseline: the pre-release migrations were squashed into it before FUSHI shipped.
// Never edit a shipped migration; add the next one. People and chats are stored as internal IDs only.
// Times are ISO 8601 strings; JSON columns are checked with json_valid.

export interface Migration {
  version: number;
  sql: string;
  /**
   * From migration 19 on (upgrade walkthrough §2.10): `expand` keeps everything the previous release reads
   * (new tables, nullable or defaulted columns, CHECK lists that only grow); `contract` drops, renames,
   * narrows or changes a meaning, and must raise the floor. Migrations 1-18 are history and carry no kind.
   */
  kind?: "expand" | "contract";
  /** A short name, for `fushid --check --json` and the upgrade's confirm card. */
  name?: string;
  /**
   * The registry's schema floor once this migration ran: the oldest schema a fushid may know and still run
   * on this registry. Set by migration 19 (the first floor) and by every contract step, never lowered.
   */
  floor?: number;
}

/** The floor a registry has once `migrations` ran: the last one that set it; undefined before floors. */
export function codeFloor(migrations: readonly Migration[]): number | undefined {
  let floor: number | undefined;
  for (const m of migrations) if (m.floor !== undefined) floor = m.floor;
  return floor;
}

const appendOnly = (table: string) => `
CREATE TRIGGER ${table}_no_update BEFORE UPDATE ON ${table}
  BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
  BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;`;

const v1 = `
-- Daemon-wide state: exactly one row. The kill switch stops everything (sessions, sends, job runs).
CREATE TABLE daemon_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  stopped          INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
  changed_at       TEXT,
  changed_by       TEXT,
  -- Key of the keyed hash over idempotent requests; generated once by fushid, never shown.
  fingerprint_key  BLOB CHECK (fingerprint_key IS NULL OR length(fingerprint_key) = 32)
) STRICT;
INSERT INTO daemon_state (id, stopped) VALUES (1, 0);

-- One line of discussion inside a chat (§4 Routing; T6). An episode is \`work\` (labelled, summarised, a
-- routing candidate) or \`chat\` (the chat's lightweight chat episode: no label or summary refresh, never a
-- candidate, closed after 30 min idle); a chat episode that turns into work is promoted to \`work\`.
CREATE TABLE episodes (
  episode_id        TEXT PRIMARY KEY,
  chat_id           TEXT NOT NULL,
  thread_id         TEXT,
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  summary           TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL,
  last_activity_at  TEXT NOT NULL,
  -- The label for asks, the origin, the message that opened it, the topic it started from, who closed it.
  label             TEXT NOT NULL DEFAULT '',
  origin            TEXT NOT NULL DEFAULT 'message' CHECK (origin IN ('message', 'alert', 'coding', 'job')),
  root_message_id   TEXT,
  topic_id          TEXT REFERENCES topics (topic_id),
  closed_at         TEXT,
  closed_by         TEXT,
  kind              TEXT NOT NULL DEFAULT 'work' CHECK (kind IN ('work', 'chat'))
) STRICT;
CREATE INDEX episodes_chat ON episodes (chat_id, status);
CREATE UNIQUE INDEX episodes_thread ON episodes (chat_id, thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX episodes_recent ON episodes (chat_id, status, last_activity_at);
CREATE INDEX episodes_kind ON episodes (chat_id, kind, status);

-- Routing inside a chat (T6): anchors (exact IDs), the people active in each episode, every message in a
-- served chat (FUSHI's and people's, for reply chains and quoted text), pending asks (held message,
-- candidates) and one row per routing decision (audit, corrections). Everything is per chat: no lookup
-- here crosses chats.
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

-- The last message fushid handled in each chat it serves, by the platform's send time: the history read at
-- start (messages missed while fushid was down) begins here, capped by the look-back. It only moves forward.
CREATE TABLE chat_cursors (
  chat_id          TEXT PRIMARY KEY,
  chat_kind        TEXT NOT NULL CHECK (chat_kind IN ('dm', 'group')),
  last_message_id  TEXT NOT NULL,
  last_message_at  TEXT NOT NULL,
  updated_at       TEXT NOT NULL
) STRICT;

-- Topics (§5), the chats they are linked to, and their append-only log.
CREATE TABLE topics (
  topic_id        TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  anchor_id       TEXT,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'mitigated', 'resolved')),
  merged_into     TEXT REFERENCES topics (topic_id),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  long_running    INTEGER NOT NULL DEFAULT 0 CHECK (long_running IN (0, 1)),
  summary         TEXT NOT NULL DEFAULT '',
  last_active_at  TEXT
) STRICT;
CREATE INDEX topics_anchor ON topics (anchor_id);

CREATE TABLE topic_chats (
  topic_id   TEXT NOT NULL REFERENCES topics (topic_id),
  chat_id    TEXT NOT NULL,
  linked_at  TEXT NOT NULL,
  PRIMARY KEY (topic_id, chat_id)
) STRICT;
CREATE INDEX topic_chats_chat ON topic_chats (chat_id);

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
-- A stopped session is fully stopped (§14 Stopping).
CREATE TABLE sessions (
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
  -- Agent SDK sessions (T7): the turn, who stopped it and when, the Claude Code process group (killed at the
  -- next start if fushid died with it), the model, the working folder the SDK session was started in (a
  -- resume needs the same one), the context dial and when it closed.
  turn              TEXT NOT NULL DEFAULT 'idle' CHECK (turn IN ('idle', 'thinking', 'waiting_approval', 'finished')),
  stopped_at        TEXT,
  stopped_by        TEXT,
  cli_pgid          INTEGER CHECK (cli_pgid IS NULL OR cli_pgid > 1),
  cli_started_at    TEXT,
  model             TEXT,
  cwd               TEXT,
  dial              TEXT CHECK (dial IS NULL OR dial IN ('relaxed', 'light', 'serious')),
  closed_at         TEXT,
  CHECK (profile <> 'coding' OR brief_id IS NOT NULL)
) STRICT;
CREATE INDEX sessions_chat ON sessions (chat_id, status);
CREATE INDEX sessions_topic ON sessions (topic_id);
CREATE INDEX sessions_activity ON sessions (last_activity_at, session_id);
CREATE INDEX sessions_episode ON sessions (episode_id, status);
CREATE TRIGGER sessions_outside_content_only_rises BEFORE UPDATE OF outside_content ON sessions
  WHEN OLD.outside_content = 1 AND NEW.outside_content = 0
  BEGIN SELECT RAISE(ABORT, 'the outside-content mark only goes up'); END;
CREATE TRIGGER sessions_profile_fixed BEFORE UPDATE OF profile, chat_id ON sessions
  WHEN NEW.profile IS NOT OLD.profile OR NEW.chat_id IS NOT OLD.chat_id
  BEGIN SELECT RAISE(ABORT, 'a session''s chat and profile are fixed'); END;

-- One row per complete transcript entry (a user turn, an assistant reply, a tool call with its result), for
-- \`sessions.show\` beyond the event window.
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

-- Hashes of the lines a session read, for the overlap check across a resume.
CREATE TABLE session_reads (
  session_id  TEXT NOT NULL REFERENCES sessions (session_id),
  line_hash   TEXT NOT NULL,
  PRIMARY KEY (session_id, line_hash)
) STRICT, WITHOUT ROWID;

-- Inbound events already seen, by the adapter's dedup ID.
CREATE TABLE event_dedup (
  dedup_id     TEXT PRIMARY KEY,
  received_at  TEXT NOT NULL
) STRICT;
CREATE INDEX event_dedup_received ON event_dedup (received_at);

-- The durable inbound queue: messages for a busy or stopped session, any message that arrived while FUSHI
-- was stopped, and messages missed while fushid was down (found by the history read at start, never answered
-- on their own), in arrival order, one row per inbound event (the adapter's dedup ID). T6/T7 deliver busy and
-- stopped-session ones; at a start the arrived-while-away ones (stopped or down) are numbered into one open
-- list, alerts first, and the owner picks which to handle (T18); the rest are skipped, also when the list
-- stays unanswered 24 h.
CREATE TABLE inbound_queue (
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
CREATE INDEX inbound_queue_status ON inbound_queue (status, reason, queue_id);
CREATE UNIQUE INDEX inbound_queue_open_list ON inbound_queue (list_number)
  WHERE status = 'queued' AND list_number IS NOT NULL;

-- Everything FUSHI sends goes through the outbox (T9), at most once per idempotency key. The origin is a
-- session, fushid itself, or fushid's own owner-DM notices (which a stop doesn't drop); the row keeps the
-- episode, the exact target, and the posted message's chat and its edit count. \`sending\` means claimed (the
-- adapter call started); \`dropped\` means a stop, a kill or staleness.
CREATE TABLE outbox (
  outbox_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key   TEXT NOT NULL UNIQUE,
  origin            TEXT NOT NULL CHECK (origin IN ('session', 'fushid', 'owner_notice')),
  chat_id           TEXT NOT NULL,
  target            TEXT NOT NULL CHECK (json_valid(target)),
  session_id        TEXT REFERENCES sessions (session_id),
  episode_id        TEXT,
  kind              TEXT NOT NULL,
  payload           TEXT NOT NULL CHECK (json_valid(payload)),
  status            TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'blocked', 'failed', 'dropped')),
  reason            TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  sent_ref          TEXT,
  sent_chat         TEXT,
  edits             INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  -- FUSHI's \`ack\` reaction ("seen, working on it") comes off when the turn that handles the message ends
  -- (finished, failed, stopped, killed) and at the kill switch: the platform's reaction ID and where taking
  -- it off stands: \`wanted\` (the turn ended; an ack still being sent comes off once it is), \`removing\`,
  -- \`done\`, \`failed\` (logged and audited once, never retried) or \`none\` (no reaction to remove).
  reaction_id       TEXT,
  unreact           TEXT CHECK (unreact IS NULL OR unreact IN ('wanted', 'removing', 'done', 'failed', 'none')),
  -- A \`post_only\` group takes a send only when it answers the owner's explicit instruction (\`post_to_group\`,
  -- or a reply to the owner's own message): the row says so, so a resend after a restart passes the same
  -- pre-send check.
  owner_instructed  INTEGER NOT NULL DEFAULT 0 CHECK (owner_instructed IN (0, 1))
) STRICT;
CREATE INDEX outbox_waiting ON outbox (status, created_at);
CREATE INDEX outbox_session ON outbox (session_id, status);
CREATE INDEX outbox_sent_ref ON outbox (sent_chat, sent_ref);
CREATE INDEX outbox_episode ON outbox (episode_id, outbox_id);
CREATE INDEX outbox_acks ON outbox (chat_id, unreact) WHERE kind = 'ack';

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

-- Approvals (§7): the exact recorded action and its hash never change once stored. A memory_write (a
-- remember that needs the owner, §13) names the target memory and fact and holds the exact text.
CREATE TABLE approvals (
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

-- Console idempotency keys (§16), kept 24 h: the keyed hash of method and params and the final outcome.
CREATE TABLE idempotency_keys (
  idempotency_key  TEXT PRIMARY KEY,
  fingerprint      TEXT NOT NULL CHECK (length(fingerprint) = 64),
  method           TEXT NOT NULL,
  outcome          TEXT NOT NULL CHECK (json_valid(outcome)),
  created_at       TEXT NOT NULL
) STRICT;
CREATE INDEX idempotency_keys_created ON idempotency_keys (created_at);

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

-- The chat adapter (T5). FUSHI's own messages, by internal message ID: only these can be edited, and
-- reactions on them are ratings.
CREATE TABLE own_messages (
  message_id  TEXT PRIMARY KEY,
  chat_id     TEXT NOT NULL,
  form        TEXT NOT NULL
                CHECK (form IN ('text', 'status', 'details', 'approval', 'setup', 'check', 'controls', 'sticker')),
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
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;

-- The controls card: one card in the owner's DM with FUSHI's state and a Stop or Start button (it replaces
-- the bot menu: nobody else sees the buttons), edited in place. It goes to the DM's top notice first and is
-- pinned only where the platform refuses that; \`placement\` records which one holds it (\`none\` until placed).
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
  updated_at  TEXT NOT NULL,
  placement   TEXT NOT NULL DEFAULT 'none' CHECK (placement IN ('none', 'top_notice', 'pin'))
) STRICT;

-- T7 host access: a session's sandboxed command refused for a host outside the allowlist becomes a card in
-- the owner's DM (\`host\` card tokens) and a request row here: the host, the session, the sanitised tool it
-- came from, and the owner's decision (allowed for every session, for this session only, or denied). The
-- newest row per host rate-limits the cards; \`allowed_session\` rows are that session's extra hosts.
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
`;

// Migration 2: a tool entry's sanitised step label (the progress card's name for the call, never its
// arguments), so the console's per-turn step log survives a restart.
const v2 = `
ALTER TABLE transcript ADD COLUMN step TEXT;
`;

// Migration 3: sticker understanding and the owner's sticker notes. Each sticker gets the library's one-line
// description (made once, from its frames, by a small model), any text it shows, whether it shows a real
// person, and the owner's note: what it means, and who the person is (an internal ID with their name and
// department as the directory gave them, or a name only). Nothing here says who sent a sticker or where:
// that stays in \`sticker_sightings\`. The owner's sticker card is a new form (\`sticker_card\`) with its own
// card token purpose (\`sticker\`), one row per card in \`sticker_cards\`. SQLite can't widen a CHECK, so
// \`own_messages\` and \`card_tokens\` are rebuilt with their rows, indexes and triggers.
const v3 = `
ALTER TABLE stickers ADD COLUMN description TEXT;
ALTER TABLE stickers ADD COLUMN caption TEXT;
ALTER TABLE stickers ADD COLUMN animated INTEGER CHECK (animated IS NULL OR animated IN (0, 1));
ALTER TABLE stickers ADD COLUMN shows_person INTEGER CHECK (shows_person IS NULL OR shows_person IN (0, 1));
ALTER TABLE stickers ADD COLUMN described_at TEXT;
ALTER TABLE stickers ADD COLUMN describe_failures INTEGER NOT NULL DEFAULT 0 CHECK (describe_failures >= 0);
ALTER TABLE stickers ADD COLUMN explanation TEXT;
ALTER TABLE stickers ADD COLUMN person_state TEXT NOT NULL DEFAULT 'unlabelled'
  CHECK (person_state IN ('unlabelled', 'labelled', 'not_person', 'skipped'));
ALTER TABLE stickers ADD COLUMN person_id TEXT;
ALTER TABLE stickers ADD COLUMN person_name TEXT;
ALTER TABLE stickers ADD COLUMN department_id TEXT;
ALTER TABLE stickers ADD COLUMN department_name TEXT;
ALTER TABLE stickers ADD COLUMN noted_at TEXT;
ALTER TABLE stickers ADD COLUMN noted_by TEXT;

-- The owner's sticker cards: which sticker, where the card is, and how the owner answered.
CREATE TABLE sticker_cards (
  card_id     TEXT PRIMARY KEY,
  sticker_id  TEXT NOT NULL REFERENCES stickers (sticker_id),
  reason      TEXT NOT NULL CHECK (reason IN ('real_person', 'owner_asked')),
  created_at  TEXT NOT NULL,
  chat_id     TEXT,
  message_id  TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'saved', 'not_person', 'skipped')),
  decided_at  TEXT,
  decided_by  TEXT,
  CHECK ((status = 'pending') = (decided_at IS NULL))
) STRICT;
CREATE INDEX sticker_cards_sticker ON sticker_cards (sticker_id, created_at);

CREATE TABLE own_messages_v3 (
  message_id  TEXT PRIMARY KEY,
  chat_id     TEXT NOT NULL,
  form        TEXT NOT NULL
                CHECK (form IN ('text', 'status', 'details', 'approval', 'setup', 'check', 'controls', 'sticker',
                                'sticker_card')),
  sent_at     TEXT NOT NULL
) STRICT;
INSERT INTO own_messages_v3 (message_id, chat_id, form, sent_at)
  SELECT message_id, chat_id, form, sent_at FROM own_messages;
DROP TABLE own_messages;
ALTER TABLE own_messages_v3 RENAME TO own_messages;
CREATE INDEX own_messages_sent ON own_messages (sent_at);

CREATE TABLE card_tokens_v3 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker')),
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
INSERT INTO card_tokens_v3 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v3 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Migration 4: the sticker send rule without departments (the chat platform's app can't read them). A
// labelled sticker's audience beyond the chats its person is in, as the owner widened it on the sticker
// card: groups FUSHI is in and people, as JSON \`{"groups": [chat IDs], "people": [{"id", "name"}]}\`
// (internal IDs). The department columns go.
const v4 = `
ALTER TABLE stickers ADD COLUMN audience TEXT
  CHECK (audience IS NULL OR (json_valid(audience) AND json_type(audience) = 'object'));
ALTER TABLE stickers DROP COLUMN department_id;
ALTER TABLE stickers DROP COLUMN department_name;
`;

// Migration 5: owner commands (T18). \`groups\`: every group FUSHI was added to or found itself in, with
// the owner's decision (the ACL stays the truth for allowed ones; undecided, ignored and left groups are
// recorded only here). \`stop_lines\`: fushid's DM line naming what a stop stopped, so \`/fushi start\`
// replying to it resumes those sessions. \`command_messages\`: the owner's commands and fushid's answers to
// them, which \`chat_history\` and quote chains leave out so they never reach a model. \`command_lists\`:
// the numbers of the last list of each kind (\`/fushi groups\`, "what's running?", alert sources, jobs).
// \`people_writes\`: every change to the owner's people notes (\`people.yaml\`), with its diff, append-only.
const v5 = `
CREATE TABLE groups (
  chat_id          TEXT PRIMARY KEY,
  status           TEXT NOT NULL CHECK (status IN ('undecided', 'allowed', 'ignored', 'left')),
  name             TEXT NOT NULL DEFAULT '',
  added_by         TEXT,
  added_at         TEXT NOT NULL,
  outside_members  INTEGER NOT NULL DEFAULT 0 CHECK (outside_members >= 0),
  updated_at       TEXT NOT NULL,
  decided_by       TEXT
) STRICT;

CREATE TABLE stop_lines (
  chat_id      TEXT NOT NULL,
  message_id   TEXT NOT NULL,
  session_ids  TEXT NOT NULL CHECK (json_valid(session_ids) AND json_type(session_ids) = 'array'),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (chat_id, message_id)
) STRICT;

CREATE TABLE command_messages (
  chat_id     TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('command', 'answer')),
  at          TEXT NOT NULL,
  PRIMARY KEY (chat_id, message_id)
) STRICT;

CREATE TABLE command_lists (
  kind   TEXT PRIMARY KEY CHECK (kind IN ('groups', 'running', 'alert_sources', 'jobs', 'people')),
  items  TEXT NOT NULL CHECK (json_valid(items) AND json_type(items) = 'array'),
  at     TEXT NOT NULL
) STRICT;

CREATE TABLE people_writes (
  write_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  person_id   TEXT NOT NULL,
  before      TEXT CHECK (before IS NULL OR json_valid(before)),
  after       TEXT CHECK (after IS NULL OR json_valid(after)),
  diff        TEXT NOT NULL,
  actor       TEXT NOT NULL,
  session_id  TEXT REFERENCES sessions (session_id),
  undoes      INTEGER REFERENCES people_writes (write_id)
) STRICT;
CREATE INDEX people_writes_person ON people_writes (person_id, write_id);
${appendOnly("people_writes")}
`;

// Migration 6 (T13, the scheduler; walkthrough docs/m0/walkthroughs/scheduler.md §2.8). SQLite can't widen
// a CHECK, so `jobs`, `job_runs` and `approvals` are rebuilt with their rows, indexes and triggers:
//   - `jobs`: `status` gains `done` (a follow-up that fired, timed out, failed or was cancelled; a timed job
//     past its end), with `ended` saying how; new `posts` (`changed` or `always`), `condition` (a condition
//     follow-up's tool, input, check and interval), `owner_set_up` (the owner set it up: the only automatic
//     sends a `post_only` group takes), `origin_message_id` (the message a follow-up quote-replies),
//     `approval_id` and `created_by`, `last_posted_hash` (a run without a state record compares its text)
//     and `failures` (failed or destination-skipped runs in a row: three pause the job);
//   - `job_runs`: the run's `session_id`, a skipped run's `reason`, how late a caught-up run started
//     (`late_ms`) and whether the owner started it by hand (`manual`);
//   - `approvals`: `kind` gains `job` (a new or changed job, created by the owner's tap);
//   - `sessions.job_id`: a job run is an ordinary session linked to its job;
//   - `tool_logins`: when the owner last logged in to each internal tool, when that login runs out, and
//     which reminders went (labels and lifetimes stay in persona config).
const v6 = `
CREATE TABLE jobs_v6 (
  job_id               TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL CHECK (kind IN ('followup', 'timed')),
  label                TEXT NOT NULL,
  -- A cron expression, or one ISO time for a follow-up at a time (a condition follow-up: its timeout).
  schedule             TEXT NOT NULL,
  timezone             TEXT NOT NULL,
  ends_at              TEXT,
  task                 TEXT NOT NULL,
  destination_chat_id  TEXT NOT NULL,
  -- A follow-up resumes this session.
  session_id           TEXT REFERENCES sessions (session_id),
  budget               TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(budget)),
  -- The small structured state record a run starts from (a follow-up: its last check).
  state                TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(state)),
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'deleted', 'done')),
  next_run_at          TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  posts                TEXT NOT NULL DEFAULT 'changed' CHECK (posts IN ('changed', 'always')),
  condition            TEXT CHECK (condition IS NULL OR json_valid(condition)),
  owner_set_up         INTEGER NOT NULL DEFAULT 0 CHECK (owner_set_up IN (0, 1)),
  origin_message_id    TEXT,
  ended                TEXT CHECK (ended IS NULL OR ended IN ('fired', 'timed_out', 'failed', 'cancelled', 'stopped', 'ended')),
  approval_id          TEXT,
  created_by           TEXT NOT NULL DEFAULT 'fushid',
  last_posted_hash     TEXT,
  failures             INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  CHECK ((status = 'done') = (ended IS NOT NULL)),
  CHECK (kind <> 'followup' OR session_id IS NOT NULL)
) STRICT;
INSERT INTO jobs_v6 (job_id, kind, label, schedule, timezone, ends_at, task, destination_chat_id, session_id,
    budget, state, status, next_run_at, created_at, updated_at)
  SELECT job_id, kind, label, schedule, timezone, ends_at, task, destination_chat_id, session_id, budget, state,
    status, next_run_at, created_at, updated_at FROM jobs;

CREATE TABLE job_runs_v6 (
  job_id       TEXT NOT NULL REFERENCES jobs_v6 (job_id),
  slot         TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  outcome      TEXT CHECK (outcome IN ('posted', 'silent', 'skipped', 'failed')),
  error        TEXT,
  cost         TEXT CHECK (cost IS NULL OR json_valid(cost)),
  session_id   TEXT REFERENCES sessions (session_id),
  reason       TEXT CHECK (reason IS NULL OR reason IN ('stopped', 'overlap', 'destination', 'missed')),
  late_ms      INTEGER CHECK (late_ms IS NULL OR late_ms >= 0),
  manual       INTEGER NOT NULL DEFAULT 0 CHECK (manual IN (0, 1)),
  PRIMARY KEY (job_id, slot)
) STRICT;
INSERT INTO job_runs_v6 (job_id, slot, started_at, finished_at, outcome, error, cost)
  SELECT job_id, slot, started_at, finished_at, outcome, error, cost FROM job_runs;
DROP TABLE job_runs;
DROP TABLE jobs;
ALTER TABLE jobs_v6 RENAME TO jobs;
ALTER TABLE job_runs_v6 RENAME TO job_runs;
CREATE INDEX jobs_due ON jobs (status, next_run_at);
CREATE INDEX jobs_session ON jobs (session_id, status);
CREATE INDEX job_runs_unfinished ON job_runs (job_id) WHERE finished_at IS NULL;

ALTER TABLE sessions ADD COLUMN job_id TEXT;
CREATE INDEX sessions_job ON sessions (job_id) WHERE job_id IS NOT NULL;

CREATE TABLE approvals_v6 (
  approval_id      TEXT PRIMARY KEY,
  kind             TEXT NOT NULL
                     CHECK (kind IN ('risky_action', 'beyond_group_profile', 'brief', 'memory_write', 'job')),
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
    AND (json_extract(action, '$.scope') = 'persona' OR json_extract(action, '$.scope') LIKE 'repo:_%'), 0)),
  -- coalesce: an action with no kind (NULL) must fail the check, not pass it.
  CHECK (kind <> 'job' OR coalesce(json_extract(action, '$.kind') = 'job', 0))
) STRICT;
INSERT INTO approvals_v6 SELECT approval_id, kind, session_id, chat_id, requested_by, reason, action, action_hash,
  risk_reasons, outside_content, brief_id, status, requested_at, expires_at, decided_at, decided_via,
  resolved_reason FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v6 RENAME TO approvals;
CREATE INDEX approvals_status ON approvals (status, expires_at);
CREATE TRIGGER approvals_action_fixed BEFORE UPDATE OF
    action, action_hash, session_id, chat_id, kind, brief_id, outside_content ON approvals
  BEGIN SELECT RAISE(ABORT, 'an approval''s recorded action is fixed'); END;
CREATE TRIGGER approvals_decided_once BEFORE UPDATE OF status ON approvals
  WHEN OLD.status <> 'pending'
  BEGIN SELECT RAISE(ABORT, 'an approval is decided once'); END;
CREATE TRIGGER approvals_no_delete BEFORE DELETE ON approvals
  BEGIN SELECT RAISE(ABORT, 'approvals are kept'); END;

CREATE TABLE tool_logins (
  login_id        TEXT PRIMARY KEY,
  logged_in_at    TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  recorded_by     TEXT NOT NULL,
  reminded_3d_at  TEXT,
  reminded_1d_at  TEXT,
  expired_at      TEXT
) STRICT;
-- Logins with nothing recorded yet, told to the owner once.
CREATE TABLE tool_logins_unrecorded_notice (
  login_id     TEXT PRIMARY KEY,
  noticed_at   TEXT NOT NULL
) STRICT;
`;

// Migration 7: \`sticker_writes\`, every change an owner session's \`sticker_update\` makes to a sticker's
// note (and its undo), append-only: the note's editable fields before and after as JSON, and the diff.
const v7 = `
CREATE TABLE sticker_writes (
  write_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  sticker_id  TEXT NOT NULL REFERENCES stickers (sticker_id),
  before      TEXT NOT NULL CHECK (json_valid(before) AND json_type(before) = 'object'),
  after       TEXT NOT NULL CHECK (json_valid(after) AND json_type(after) = 'object'),
  diff        TEXT NOT NULL,
  actor       TEXT NOT NULL,
  session_id  TEXT REFERENCES sessions (session_id),
  undoes      INTEGER REFERENCES sticker_writes (write_id)
) STRICT;
CREATE INDEX sticker_writes_sticker ON sticker_writes (sticker_id, write_id);
${appendOnly("sticker_writes")}
`;

// Migration 8 (T11, docs/m0/walkthroughs/topics.md §2.6), after T13's v6 and the sticker notes' v7. What
// it does, in order:
//   1. `topics`: kind (incident or project), how it was made, merged titles kept as labels, when it ended,
//      was archived or last nudged, and the `deleting` mark the owner's confirmed delete sets.
//   2. `topic_chats`: how a chat was linked (`share` makes it the topic's room) and a sticky unlink.
//   3. `topic_log`: the chat an entry was written in, the message it cites, a status entry's status, and
//      fushid's own note events; its delete trigger is replaced so a deletion the owner confirmed (the
//      topic marked `deleting`) goes through. Updates stay refused.
//   4. `episode_anchors`: when a key was last seen and, for an incident key, when it stops matching; an
//      index on the anchor for the Linker's cross-chat lookup.
//   5. New tables: `topic_anchors` (the keys that link chats), `topic_relations`, `topic_merges` (with the
//      re-pointed rows an unmerge reverses), `topic_notices` (the DM lines a "not related" reply targets),
//      `topic_cards` (suggestion, merge-or-relate, nudge and delete cards), `pending_shares`.
//   6. `card_tokens` rebuilt to allow purpose `topic`.
const vTopics = `
ALTER TABLE topics ADD COLUMN kind TEXT NOT NULL DEFAULT 'incident' CHECK (kind IN ('incident', 'project'));
ALTER TABLE topics ADD COLUMN created_via TEXT
  CHECK (created_via IS NULL OR created_via IN ('key', 'share', 'owner', 'owner_link', 'suggestion'));
ALTER TABLE topics ADD COLUMN labels TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(labels));
ALTER TABLE topics ADD COLUMN resolved_at TEXT;
ALTER TABLE topics ADD COLUMN archived_at TEXT;
ALTER TABLE topics ADD COLUMN nudged_at TEXT;
ALTER TABLE topics ADD COLUMN deleting INTEGER NOT NULL DEFAULT 0 CHECK (deleting IN (0, 1));

ALTER TABLE topic_chats ADD COLUMN via TEXT;
ALTER TABLE topic_chats ADD COLUMN unlinked_at TEXT;
ALTER TABLE topic_chats ADD COLUMN unlinked_by TEXT;

ALTER TABLE topic_log ADD COLUMN chat_id TEXT;
ALTER TABLE topic_log ADD COLUMN message_id TEXT;
ALTER TABLE topic_log ADD COLUMN status TEXT
  CHECK (status IS NULL OR status IN ('open', 'mitigated', 'resolved', 'done'));
ALTER TABLE topic_log ADD COLUMN event TEXT;
DROP TRIGGER topic_log_no_delete;
CREATE TRIGGER topic_log_no_delete BEFORE DELETE ON topic_log
  WHEN coalesce((SELECT deleting FROM topics WHERE topic_id = OLD.topic_id), 0) = 0
  BEGIN SELECT RAISE(ABORT, 'topic_log is append-only'); END;

ALTER TABLE episode_anchors ADD COLUMN last_seen_at TEXT;
ALTER TABLE episode_anchors ADD COLUMN expires_at TEXT;
CREATE INDEX episode_anchors_anchor ON episode_anchors (anchor);

CREATE TABLE topic_anchors (
  topic_id      TEXT NOT NULL REFERENCES topics (topic_id),
  anchor        TEXT NOT NULL,
  kind          TEXT NOT NULL,
  added_at      TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  -- Incident keys stop matching here; exact IDs have none.
  expires_at    TEXT,
  PRIMARY KEY (topic_id, anchor)
) STRICT;
CREATE INDEX topic_anchors_anchor ON topic_anchors (anchor);

CREATE TABLE topic_relations (
  relation_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  from_topic   TEXT NOT NULL REFERENCES topics (topic_id),
  to_topic     TEXT NOT NULL REFERENCES topics (topic_id),
  relation     TEXT NOT NULL CHECK (relation IN ('related', 'caused_by', 'follow_up_of', 'part_of')),
  via          TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  removed_at   TEXT,
  CHECK (from_topic <> to_topic)
) STRICT;
CREATE INDEX topic_relations_from ON topic_relations (from_topic);
CREATE INDEX topic_relations_to ON topic_relations (to_topic);

CREATE TABLE topic_merges (
  merge_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  from_topic  TEXT NOT NULL REFERENCES topics (topic_id),
  into_topic  TEXT NOT NULL REFERENCES topics (topic_id),
  via         TEXT NOT NULL,
  at          TEXT NOT NULL,
  moves       TEXT NOT NULL CHECK (json_valid(moves)),
  undone_at   TEXT
) STRICT;

CREATE TABLE topic_notices (
  message_id  TEXT NOT NULL,
  chat_id     TEXT NOT NULL,
  topic_id    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('link', 'merge')),
  ref         TEXT NOT NULL,
  at          TEXT NOT NULL,
  PRIMARY KEY (chat_id, message_id)
) STRICT;

CREATE TABLE topic_cards (
  card_id     TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('suggest_topic', 'suggest_link', 'merge_relate', 'nudge', 'delete')),
  payload     TEXT NOT NULL CHECK (json_valid(payload)),
  episode_id  TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'decided', 'expired')),
  choice      TEXT,
  chat_id     TEXT,
  message_id  TEXT,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  decided_at  TEXT
) STRICT;
CREATE INDEX topic_cards_kind ON topic_cards (kind, created_at);
CREATE INDEX topic_cards_episode ON topic_cards (episode_id, kind);

CREATE TABLE pending_shares (
  share_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  source_chat_id  TEXT NOT NULL,
  episode_id      TEXT,
  shared_chat_id  TEXT NOT NULL,
  shared_name     TEXT NOT NULL DEFAULT '',
  at              TEXT NOT NULL,
  until           TEXT NOT NULL
) STRICT;
CREATE INDEX pending_shares_chat ON pending_shares (shared_chat_id);

CREATE TABLE card_tokens_t11 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic')),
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
INSERT INTO card_tokens_t11 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_t11 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Migration 9 (T14, docs/m0/walkthroughs/knowledge.md §2.6), after T11's v8: the privileged-read marks. `knowledge_reads`: the owner-only and restricted knowledge
// docs each session has read (or saw in a search, or inherited, or got from something a marked session
// wrote), with the audience a restricted doc had then; a `post_to_group` from a marked session needs the
// owner's approval (walkthrough knowledge.md §2.6). `knowledge_carried`: the same marks on what a marked
// session wrote (a memory fact, a people note; T11's topic entries and T13's jobs use the same table), so a
// session that reads it is marked too (Q7). Doc IDs and chat handles only; no doc text.
const v9 = `
CREATE TABLE knowledge_reads (
  session_id  TEXT NOT NULL,
  doc_id      TEXT NOT NULL,
  class       TEXT NOT NULL CHECK (class IN ('restricted', 'owner-only')),
  audience    TEXT NOT NULL CHECK (json_valid(audience) AND json_type(audience) = 'array'),
  via         TEXT NOT NULL,
  at          TEXT NOT NULL,
  PRIMARY KEY (session_id, doc_id)
) STRICT;

CREATE TABLE knowledge_carried (
  target      TEXT NOT NULL,
  doc_id      TEXT NOT NULL,
  class       TEXT NOT NULL CHECK (class IN ('restricted', 'owner-only')),
  audience    TEXT NOT NULL CHECK (json_valid(audience) AND json_type(audience) = 'array'),
  session_id  TEXT NOT NULL,
  at          TEXT NOT NULL,
  PRIMARY KEY (target, doc_id)
) STRICT;
`;

// Migration 10 (T12, docs/m0/walkthroughs/coding.md §2.6), after T14's v9: coding sessions. \`worktrees\`:
// one row per approved brief fushid starts (or queues), the only worktrees and local branches fushid ever
// removes; its MR as the code-host pack reported it (url, id, state, the tip it has). \`sessions.close_reason\`:
// why a session closed (a coding session: merged, closed, abandoned, done, idle, missing). \`card_tokens\`
// rebuilt with the purpose \`coding\` (the cleanup, idle and failed-start cards), rows and triggers kept.
const v10 = `
CREATE TABLE worktrees (
  worktree_id       TEXT PRIMARY KEY,
  repo_id           TEXT NOT NULL,
  brief_id          TEXT NOT NULL REFERENCES briefs (brief_id),
  approval_id       TEXT NOT NULL,
  drafted_by        TEXT,
  session_id        TEXT REFERENCES sessions (session_id),
  subject           TEXT NOT NULL,
  path              TEXT NOT NULL,
  branch            TEXT NOT NULL,
  base              TEXT NOT NULL,
  base_commit       TEXT CHECK (base_commit IS NULL OR length(base_commit) = 40),
  state             TEXT NOT NULL
                      CHECK (state IN ('queued', 'creating', 'active', 'paused', 'removed', 'kept', 'failed')),
  reason            TEXT,
  mr_url            TEXT,
  mr_id             TEXT,
  mr_state          TEXT CHECK (mr_state IS NULL OR mr_state IN ('opened', 'merged', 'closed')),
  mr_sha            TEXT,
  mr_checked_at     TEXT,
  created_at        TEXT NOT NULL,
  last_activity_at  TEXT NOT NULL,
  keep_until        TEXT,
  idle_card_at      TEXT,
  removed_at        TEXT
) STRICT;
CREATE UNIQUE INDEX worktrees_path ON worktrees (path) WHERE state IN ('creating', 'active', 'paused', 'kept');
CREATE UNIQUE INDEX worktrees_branch ON worktrees (repo_id, branch)
  WHERE state IN ('creating', 'active', 'paused', 'kept');
CREATE INDEX worktrees_state ON worktrees (state, created_at);
CREATE INDEX worktrees_session ON worktrees (session_id);

ALTER TABLE sessions ADD COLUMN close_reason TEXT CHECK (close_reason IS NULL OR length(close_reason) <= 40);

CREATE TABLE card_tokens_t12 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding')),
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
INSERT INTO card_tokens_t12 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_t12 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Migration 11 (skills and packs): \`skill_offers\`, one row per upstream change of a skills source the
// owner was offered (a DM card: Pin, Not now), and what became of it; \`skill_checks\`, each source's last
// update check; \`tool_fingerprints\`, the sha256 of each manifest program on PATH (the owner is told once
// when one changes; nothing is blocked). \`card_tokens\` rebuilt with the purpose \`skills\`, rows and
// triggers kept.
const v11 = `
CREATE TABLE skill_offers (
  offer_id     TEXT PRIMARY KEY,
  source_id    TEXT NOT NULL,
  from_commit  TEXT CHECK (from_commit IS NULL OR length(from_commit) = 40),
  to_commit    TEXT NOT NULL CHECK (length(to_commit) = 40),
  state        TEXT NOT NULL CHECK (state IN ('pending', 'pinned', 'declined', 'superseded', 'failed')),
  summary      TEXT NOT NULL CHECK (json_valid(summary)),
  reason       TEXT,
  chat_id      TEXT,
  message_id   TEXT,
  created_at   TEXT NOT NULL,
  decided_at   TEXT,
  decided_by   TEXT
) STRICT;
CREATE INDEX skill_offers_source ON skill_offers (source_id, created_at);
CREATE UNIQUE INDEX skill_offers_head ON skill_offers (source_id, to_commit) WHERE state <> 'superseded';

CREATE TABLE skill_checks (
  source_id   TEXT PRIMARY KEY,
  checked_at  TEXT NOT NULL,
  head        TEXT CHECK (head IS NULL OR length(head) = 40),
  error       TEXT
) STRICT;

CREATE TABLE tool_fingerprints (
  program      TEXT PRIMARY KEY,
  path         TEXT NOT NULL,
  sha256       TEXT NOT NULL CHECK (length(sha256) = 64),
  recorded_at  TEXT NOT NULL,
  notified_sha TEXT
) STRICT;

CREATE TABLE card_tokens_v11 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills')),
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
INSERT INTO card_tokens_v11 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v11 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Migration 12 (T5), after v11 (skills and packs): the alert poll's cursors. The platform may not push
// other bots' messages (`capabilities.botMessagesPushed: false`), so fushid reads the history of each served
// group with an alert source listed for it (src/core/adapter/alertpoll.ts) from here: the send time of the
// newest message the poll read there. Kept apart from `chat_cursors`, which people's live messages move
// past bot messages no poll has read yet. A row is made when a group starts being polled (at "now") and
// removed when it stops.
const v12 = `
CREATE TABLE alert_poll_cursors (
  chat_id          TEXT PRIMARY KEY,
  last_message_id  TEXT,
  last_message_at  TEXT NOT NULL,
  updated_at       TEXT NOT NULL
) STRICT;
`;

// Migration 13 (T19, docs/m0/walkthroughs/metrics.md): usage metrics. A timed job may carry a built-in
// `action` that fushid runs in code instead of a session (only the weekly usage report); `metrics_cards`
// holds the report job's one-time offer and each week's time-saved question with the owner's answer; card
// tokens gain the purpose `metrics`. Everything else the report counts is read from the audit log.
const v13 = `
ALTER TABLE jobs ADD COLUMN action TEXT CHECK (action IS NULL OR action IN ('usage_report'));

CREATE TABLE metrics_cards (
  card_id      TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('offer', 'saved')),
  -- A time-saved card: the start of the week it asks about (ISO 8601); one card per week.
  week         TEXT,
  chat_id      TEXT,
  message_id   TEXT,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'declined')),
  answer       TEXT CHECK (answer IS NULL OR answer IN ('none', 'under_half_hour', 'one_to_two_hours', 'over_two_hours')),
  created_at   TEXT NOT NULL,
  answered_at  TEXT,
  answered_by  TEXT,
  CHECK ((kind = 'saved') = (week IS NOT NULL)),
  CHECK ((status = 'pending') = (answered_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX metrics_cards_offer ON metrics_cards (kind) WHERE kind = 'offer';
CREATE UNIQUE INDEX metrics_cards_week ON metrics_cards (week) WHERE week IS NOT NULL;

CREATE TABLE card_tokens_v13 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills', 'metrics')),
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

// Migration 14 (T17, docs/m0/walkthroughs/evals.md §1b): the eval suite's save cards. One row per episode,
// ever: made when a turn of an incident-context session (dial `serious`) ends, or at once when the owner
// rates one of FUSHI's replies 👎; `waiting` until the episode was quiet for the chat window (a rating:
// due at once), then the card in the owner's DM (`offered`, open 7 days), then saved as a case,
// declined or expired. The case itself is a file under `~/.fushi/evals/cases/`. Card tokens gain the
// purpose `evals`.
const v14 = `
CREATE TABLE eval_cards (
  card_id           TEXT PRIMARY KEY,
  episode_id        TEXT NOT NULL UNIQUE,
  chat_id           TEXT NOT NULL,
  via               TEXT NOT NULL CHECK (via IN ('incident', 'rating')),
  status            TEXT NOT NULL DEFAULT 'waiting'
                      CHECK (status IN ('waiting', 'offered', 'saved', 'declined', 'expired')),
  -- When a waiting card goes: the last incident turn's end plus the quiet time, or a rating's time.
  due_at            TEXT NOT NULL,
  -- A rating's card: the reply the owner rated 👎, and when.
  rated_message_id  TEXT,
  rated_at          TEXT,
  -- The card in the owner's DM, once sent.
  card_chat_id      TEXT,
  message_id        TEXT,
  sent_at           TEXT,
  case_id           TEXT CHECK (case_id IS NULL OR case_id GLOB 'C[0-9]*'),
  created_at        TEXT NOT NULL,
  decided_at        TEXT,
  decided_by        TEXT,
  CHECK ((status = 'saved') = (case_id IS NOT NULL))
) STRICT;
CREATE INDEX eval_cards_status ON eval_cards (status, due_at);
CREATE INDEX eval_cards_message ON eval_cards (card_chat_id, message_id);

CREATE TABLE card_tokens_v14 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills', 'metrics', 'evals')),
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
INSERT INTO card_tokens_v14 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v14 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Migration 15 (follow-ups, docs/m0/walkthroughs/followups.md §2.7, Q2): every message a turn takes keeps
// its row until that turn ends, so a crash mid-turn loses nothing. A message delivered at once gets a row
// with the reason `taken`; `taken_by` names the turn (`<session>:<n>`, the session's `turns` counter) and
// `taken_at` when it took the row; the turn's end resolves its rows `handled`. At a start, rows a dead
// turn took come back `busy` with `restarted` set (and `taken_at` kept, for the note of what was sent
// after each), for the session's next turn.
const v15 = `
CREATE TABLE inbound_queue_v15 (
  queue_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_id         TEXT NOT NULL UNIQUE,
  chat_id          TEXT NOT NULL,
  episode_id       TEXT REFERENCES episodes (episode_id),
  session_id       TEXT REFERENCES sessions (session_id),
  sender           TEXT NOT NULL,
  text             TEXT NOT NULL,
  payload          TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  reason           TEXT NOT NULL
                     CHECK (reason IN ('busy', 'session_stopped', 'arrived_while_stopped', 'arrived_while_down', 'taken')),
  alert            INTEGER NOT NULL DEFAULT 0 CHECK (alert IN (0, 1)),
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'handled', 'skipped', 'dropped')),
  received_at      TEXT NOT NULL,
  list_number      INTEGER CHECK (list_number IS NULL OR list_number >= 1),
  listed_at        TEXT,
  resolved_at      TEXT,
  -- The turn that took it (\`<session>:<n>\`), and when; a dead turn's rows keep \`taken_at\` once restarted.
  taken_by         TEXT,
  taken_at         TEXT,
  restarted        INTEGER NOT NULL DEFAULT 0 CHECK (restarted IN (0, 1)),
  CHECK ((status = 'queued') = (resolved_at IS NULL)),
  CHECK ((list_number IS NULL) = (listed_at IS NULL)),
  CHECK (list_number IS NULL OR reason IN ('arrived_while_stopped', 'arrived_while_down')),
  CHECK (taken_by IS NULL OR taken_at IS NOT NULL),
  CHECK (reason <> 'taken' OR session_id IS NOT NULL)
) STRICT;
INSERT INTO inbound_queue_v15 (queue_id, dedup_id, chat_id, episode_id, session_id, sender, text, payload, reason,
  alert, status, received_at, list_number, listed_at, resolved_at)
  SELECT queue_id, dedup_id, chat_id, episode_id, session_id, sender, text, payload, reason, alert, status,
    received_at, list_number, listed_at, resolved_at FROM inbound_queue;
DROP TABLE inbound_queue;
ALTER TABLE inbound_queue_v15 RENAME TO inbound_queue;
CREATE INDEX inbound_queue_status ON inbound_queue (status, reason, queue_id);
CREATE UNIQUE INDEX inbound_queue_open_list ON inbound_queue (list_number)
  WHERE status = 'queued' AND list_number IS NOT NULL;
CREATE INDEX inbound_queue_taken ON inbound_queue (taken_by) WHERE taken_by IS NOT NULL;
ALTER TABLE sessions ADD COLUMN turns INTEGER NOT NULL DEFAULT 0 CHECK (turns >= 0);
`;

// Migration 16 (follow-ups, docs/m0/walkthroughs/followups.md §2.2, §3.8): a follow-up's row keeps the uuid
// it went into the session's input with (the runtime names it in a turn's consumed messages and in an
// interrupt's receipt) and when the session read it (\`seen_at\`).
const v16 = `
ALTER TABLE inbound_queue ADD COLUMN uuid TEXT;
ALTER TABLE inbound_queue ADD COLUMN seen_at TEXT;
`;

// Migration 17 (repo clones, docs/m0/walkthroughs/repo-clones.md §2.7): \`repo_clones\`, one row per
// registered repo with a \`remote\`: FUSHI's own clone under \`~/.fushi/repos/<id>\`, its state, its fetches and
// gc, and the owner's \`.git\` reads used before the move (\`former_git_dir\`, for eval captures); written only by
// Clones (src/core/workspace/clones.ts). A worktree row gains its \`layout\` (\`checkout\`: T12's worktree of
// the owner's \`.git\`, every row from before; \`clone\`: a per-session clone borrowing objects from FUSHI's
// clone) and the clone's \`keep_ref\` holding its base. Card tokens gain the purpose \`repos\` (the card that
// asks to delete a removed repo's clone).
const v17 = `
CREATE TABLE repo_clones (
  repo_id           TEXT PRIMARY KEY,
  remote            TEXT NOT NULL,
  path              TEXT NOT NULL,
  state             TEXT NOT NULL
                      CHECK (state IN ('waiting', 'cloning', 'ready', 'failed', 'orphaned', 'removing')),
  -- Why a \`waiting\` row waits (\`disk\`, \`stopped\`), or a first clone's progress (\`41%\`).
  wait_reason       TEXT,
  size_bytes        INTEGER CHECK (size_bytes IS NULL OR size_bytes >= 0),
  estimate_bytes    INTEGER CHECK (estimate_bytes IS NULL OR estimate_bytes >= 0),
  created_at        TEXT NOT NULL,
  last_fetch_at     TEXT,
  last_fetch_ok_at  TEXT,
  last_fetch_error  TEXT,
  fail_count        INTEGER NOT NULL DEFAULT 0 CHECK (fail_count >= 0),
  -- When the owner was last told a fetch (or the first clone) fails; cleared by the recovery line.
  reported_at       TEXT,
  last_gc_at        TEXT,
  former_git_dir    TEXT
) STRICT;

ALTER TABLE worktrees ADD COLUMN layout TEXT NOT NULL DEFAULT 'checkout' CHECK (layout IN ('checkout', 'clone'));
ALTER TABLE worktrees ADD COLUMN keep_ref TEXT CHECK (keep_ref IS NULL OR keep_ref GLOB 'refs/fushi/keep/*');

CREATE TABLE card_tokens_v17 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills', 'metrics', 'evals', 'repos')),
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
INSERT INTO card_tokens_v17 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v17 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Setup (coordinator walkthrough §2.9, owner decisions 2026-11-17): where a coding tree's setup steps stand
// (\`running\`, \`waiting\` on the owner's card, \`ok\`, \`skipped\` when the owner started it anyway, \`none\`), and
// fushid's own JSON note of the run (the step reached, each step's outcome, what a card waits on).
const v18 = `
ALTER TABLE worktrees ADD COLUMN setup_status TEXT
  CHECK (setup_status IS NULL OR setup_status IN ('running', 'waiting', 'ok', 'skipped', 'none'));
ALTER TABLE worktrees ADD COLUMN setup_note TEXT CHECK (setup_note IS NULL OR json_valid(setup_note));
`;

// Migration 19 (upgrade walkthrough §2.5, §2.9, §2.10; v0.2.0, the first release with a floor). Additive:
//   - `schema_compat`: the registry's schema floor, one row; it starts at 18, the last schema before this
//     design (migrations 1-18 were destructive in places, so nothing older can run here).
//   - `upgrades`: one row per `/fushi upgrade`, at most one open; `release_tags`: the first commit each
//     release tag was seen on in FUSHI's clone (a moved tag is refused).
//   - `inbound_queue`: `held_at_shutdown` (a clean shutdown kept a turn's rows taken) and `restarted_by`
//     (`shutdown` or `crash`: why they came back).
//   - `approvals` rebuilt so `status` may also be `cancelled` (a restart cancelled it; not refused).
//   - `card_tokens` rebuilt with the purpose `upgrade`.
const v19 = `
CREATE TABLE schema_compat (
  id     INTEGER PRIMARY KEY CHECK (id = 1),
  floor  INTEGER NOT NULL CHECK (floor >= 1)
) STRICT;

CREATE TABLE upgrades (
  upgrade_id           TEXT PRIMARY KEY,
  from_commit          TEXT NOT NULL,
  from_version         TEXT,
  to_tag               TEXT,
  to_commit            TEXT,
  direction            TEXT CHECK (direction IS NULL OR direction IN ('up', 'back')),
  state                TEXT NOT NULL
                         CHECK (state IN ('preparing', 'offered', 'draining', 'asking', 'switching', 'trial',
                                          'refused', 'cancelled', 'expired', 'done', 'not_confirmed', 'failed')),
  step                 TEXT,
  reason               TEXT,
  mode                 TEXT CHECK (mode IS NULL OR mode IN ('idle', 'now')),
  slot                 TEXT,
  -- What the prepared slot's \`fushid --check --json\` said of the schema, and the card's facts.
  prepared             TEXT CHECK (prepared IS NULL OR json_valid(prepared)),
  card_message_id      TEXT,
  question_message_id  TEXT,
  drain_deadline       TEXT,
  asked_at             TEXT,
  requested_at         TEXT NOT NULL,
  switched_at          TEXT,
  promoted_at          TEXT,
  finished_at          TEXT,
  reported_at          TEXT
) STRICT;
CREATE INDEX upgrades_state ON upgrades (state, requested_at);

CREATE TABLE release_tags (
  tag            TEXT PRIMARY KEY,
  commit_sha     TEXT NOT NULL CHECK (length(commit_sha) = 40),
  first_seen_at  TEXT NOT NULL,
  -- A later sighting on another commit: refused for good.
  moved_to       TEXT,
  moved_seen_at  TEXT
) STRICT;

ALTER TABLE inbound_queue ADD COLUMN held_at_shutdown TEXT;
ALTER TABLE inbound_queue ADD COLUMN restarted_by TEXT
  CHECK (restarted_by IS NULL OR restarted_by IN ('shutdown', 'crash'));

CREATE TABLE approvals_v19 (
  approval_id      TEXT PRIMARY KEY,
  kind             TEXT NOT NULL
                     CHECK (kind IN ('risky_action', 'beyond_group_profile', 'brief', 'memory_write', 'job')),
  session_id       TEXT NOT NULL REFERENCES sessions (session_id),
  chat_id          TEXT NOT NULL,
  requested_by     TEXT,
  reason           TEXT NOT NULL,
  action           TEXT NOT NULL CHECK (json_valid(action)),
  action_hash      TEXT NOT NULL CHECK (length(action_hash) = 64),
  risk_reasons     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(risk_reasons)),
  outside_content  INTEGER NOT NULL CHECK (outside_content IN (0, 1)),
  brief_id         TEXT REFERENCES briefs (brief_id),
  status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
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
    AND (json_extract(action, '$.scope') = 'persona' OR json_extract(action, '$.scope') LIKE 'repo:_%'), 0)),
  CHECK (kind <> 'job' OR coalesce(json_extract(action, '$.kind') = 'job', 0))
) STRICT;
INSERT INTO approvals_v19 SELECT approval_id, kind, session_id, chat_id, requested_by, reason, action, action_hash,
  risk_reasons, outside_content, brief_id, status, requested_at, expires_at, decided_at, decided_via,
  resolved_reason FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_v19 RENAME TO approvals;
CREATE INDEX approvals_status ON approvals (status, expires_at);
CREATE TRIGGER approvals_action_fixed BEFORE UPDATE OF
    action, action_hash, session_id, chat_id, kind, brief_id, outside_content ON approvals
  BEGIN SELECT RAISE(ABORT, 'an approval''s recorded action is fixed'); END;
CREATE TRIGGER approvals_decided_once BEFORE UPDATE OF status ON approvals
  WHEN OLD.status <> 'pending'
  BEGIN SELECT RAISE(ABORT, 'an approval is decided once'); END;
CREATE TRIGGER approvals_no_delete BEFORE DELETE ON approvals
  BEGIN SELECT RAISE(ABORT, 'approvals are kept'); END;

CREATE TABLE card_tokens_v19 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills', 'metrics', 'evals', 'repos', 'upgrade')),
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
INSERT INTO card_tokens_v19 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v19 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

const v20 = `
-- Owner sessions' write grants (walkthrough write-scope.md): a write outside an owner session's own places
-- asks the owner on a card; each card is one request row, and each tap on a grant is one grant row. A
-- session grant covers only the session that asked; an always grant every owner session until revoked.
CREATE TABLE write_grant_requests (
  request_id       TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL,
  folder           TEXT NOT NULL,
  target           TEXT NOT NULL,
  source           TEXT NOT NULL,
  outside_content  INTEGER NOT NULL DEFAULT 0 CHECK (outside_content IN (0, 1)),
  status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'session', 'always', 'denied', 'cancelled')),
  reason           TEXT,
  chat_id          TEXT,
  message_id       TEXT,
  created_at       TEXT NOT NULL,
  decided_at       TEXT,
  decided_by       TEXT,
  CHECK ((status = 'pending') = (decided_at IS NULL))
) STRICT;
CREATE INDEX write_grant_requests_session ON write_grant_requests (session_id, status);
CREATE TRIGGER write_grant_requests_decided_once BEFORE UPDATE OF status ON write_grant_requests
  WHEN OLD.status <> 'pending'
  BEGIN SELECT RAISE(ABORT, 'a write grant request is decided once'); END;

CREATE TABLE write_grants (
  grant_id    TEXT PRIMARY KEY,
  folder      TEXT NOT NULL,
  scope       TEXT NOT NULL CHECK (scope IN ('session', 'always')),
  session_id  TEXT NOT NULL,
  request_id  TEXT NOT NULL UNIQUE REFERENCES write_grant_requests (request_id),
  granted_at  TEXT NOT NULL,
  granted_by  TEXT NOT NULL,
  revoked_at  TEXT,
  revoked_by  TEXT,
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
) STRICT;
CREATE INDEX write_grants_live ON write_grants (scope, revoked_at);
CREATE TRIGGER write_grants_fixed BEFORE UPDATE OF
    grant_id, folder, scope, session_id, request_id, granted_at, granted_by ON write_grants
  BEGIN SELECT RAISE(ABORT, 'a write grant is fixed once made'); END;
CREATE TRIGGER write_grants_revoked_once BEFORE UPDATE OF revoked_at ON write_grants
  WHEN OLD.revoked_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a write grant is revoked once'); END;
CREATE TRIGGER write_grants_no_delete BEFORE DELETE ON write_grants
  BEGIN SELECT RAISE(ABORT, 'write grants are kept'); END;

CREATE TABLE card_tokens_v20 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills', 'metrics', 'evals', 'repos', 'upgrade', 'grant')),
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
INSERT INTO card_tokens_v20 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v20 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Migration 21 (safeguards §3, step 1): a memory write carries its author session's outside-content mark
// at the time of the write (1 marked, 0 clean; NULL for writes no session made, and before this column), so
// later reads of a fact can tell content a marked session wrote (safeguards step 3). Additive.
const v21 = `
ALTER TABLE memory_writes ADD COLUMN author_outside INTEGER
  CHECK (author_outside IS NULL OR author_outside IN (0, 1));
`;

// Migration 22 (safeguards §2.6, the Rule of Two): a job seeded by text a marked session wrote is marked
// itself: the drafting session's mark when the owner created or changed it, or a run's that left its state
// record. NULL: clean. The text is the first source, for the run's mark. Additive.
const v22 = `
ALTER TABLE jobs ADD COLUMN outside_source TEXT;
`;

// Migration 23 (safeguards §4, step 3: taint completeness): what a session writes carries its author's
// outside-content mark, so a session that reads it takes the mark. `author_mark` holds the author session's
// first source when it was marked at the write, '' when it was clean, and NULL for rows from before this
// column or written by no session (a reader then goes by the author session's mark now, if there is one).
// `content_type`: a chat message's content type when it isn't plain text or a post (a forwarded card, a
// file, a sticker), so a quote of the owner's message knows the owner didn't type it. Additive.
const v23 = `
ALTER TABLE topic_log ADD COLUMN author_mark TEXT;
ALTER TABLE people_writes ADD COLUMN author_mark TEXT;
ALTER TABLE chat_messages ADD COLUMN content_type TEXT;
`;

// Migration 24 (knowledge walkthrough §2.8): knowledge docs read from a registered repo. Each referenced
// file's content hash as the owner has it (recorded when the doc is first served, moved on by a Keep or a
// Make owner-only), the change notices (one per file version), the owner's class overrides, and which
// services a session was already given a hint about. `card_tokens` rebuilt to allow purpose `knowledge`.
// Additive: new tables, and a CHECK list that only grows.
const v24 = `
CREATE TABLE knowledge_ref_files (
  doc_id           TEXT NOT NULL,
  path             TEXT NOT NULL,
  repo             TEXT NOT NULL,
  hash             TEXT NOT NULL CHECK (length(hash) = 64),
  commit_sha       TEXT NOT NULL CHECK (length(commit_sha) = 40),
  noticed_hash     TEXT CHECK (noticed_hash IS NULL OR length(noticed_hash) = 64),
  first_served_at  TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (doc_id, path)
) STRICT;

CREATE TABLE knowledge_ref_notices (
  notice_id    TEXT PRIMARY KEY,
  doc_id       TEXT NOT NULL,
  path         TEXT NOT NULL,
  repo         TEXT NOT NULL,
  from_hash    TEXT NOT NULL CHECK (length(from_hash) = 64),
  to_hash      TEXT NOT NULL CHECK (length(to_hash) = 64),
  from_commit  TEXT NOT NULL CHECK (length(from_commit) = 40),
  to_commit    TEXT NOT NULL CHECK (length(to_commit) = 40),
  state        TEXT NOT NULL DEFAULT 'pending'
                 CHECK (state IN ('pending', 'kept', 'owner_only', 'superseded')),
  chat_id      TEXT,
  message_id   TEXT,
  created_at   TEXT NOT NULL,
  decided_at   TEXT,
  decided_by   TEXT,
  UNIQUE (doc_id, path, to_hash),
  CHECK ((state IN ('pending', 'superseded')) = (decided_by IS NULL))
) STRICT;
CREATE INDEX knowledge_ref_notices_doc ON knowledge_ref_notices (doc_id, path, state);

CREATE TABLE knowledge_class_overrides (
  doc_id     TEXT PRIMARY KEY,
  class      TEXT NOT NULL CHECK (class IN ('owner-only')),
  set_at     TEXT NOT NULL,
  set_by     TEXT NOT NULL,
  notice_id  TEXT
) STRICT;

CREATE TABLE session_service_hints (
  session_id  TEXT NOT NULL,
  service     TEXT NOT NULL,
  at          TEXT NOT NULL,
  PRIMARY KEY (session_id, service)
) STRICT;

CREATE TABLE card_tokens_v24 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills', 'metrics', 'evals', 'repos', 'upgrade', 'grant', 'knowledge')),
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
INSERT INTO card_tokens_v24 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v24 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Safeguards §4 (owner decision 2026-11-20): a write grant the owner also trusts ("this folder's contents are
// mine"): reading it keeps a session clean, like `sessions.trustedFolders`. Fixed once made; revoked with the
// grant. Additive: a column with a default.
const v25 = `
ALTER TABLE write_grants ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0 CHECK (trusted IN (0, 1));
CREATE TRIGGER write_grants_trusted_fixed BEFORE UPDATE OF trusted ON write_grants
  BEGIN SELECT RAISE(ABORT, 'a write grant is fixed once made'); END;
`;

// Genericity §4.0 (PR 1): the chat adapter the registry belongs to, recorded at the first start (an existing
// registry at its first start after this migration) and fixed from then on; a start with another adapter is
// refused, since every internal ID here names the recorded one. Additive: a nullable column, which an older
// fushid doesn't read.
const v26 = `
ALTER TABLE daemon_state ADD COLUMN adapter TEXT CHECK (adapter IS NULL OR adapter GLOB '[a-z]*');
CREATE TRIGGER daemon_state_adapter_fixed BEFORE UPDATE OF adapter ON daemon_state
  WHEN OLD.adapter IS NOT NULL AND NEW.adapter IS NOT OLD.adapter
  BEGIN SELECT RAISE(ABORT, 'the registry records one chat adapter'); END;
`;

// Migration 27 (safeguards §5): the research card, a tainted owner session's own web questions on one
// card in the owner's DM (src/core/research/card.ts). `card_tokens` rebuilt to allow purpose `research`. The
// card itself lives in fushid's memory only (its questions are never written down). Additive: a CHECK list
// that only grows.
const v27 = `
CREATE TABLE card_tokens_v27 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills', 'metrics', 'evals', 'repos', 'upgrade', 'grant', 'knowledge', 'research')),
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
INSERT INTO card_tokens_v27 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v27 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Migration 28 (safeguards §5): a session that read internal docs through a pack's manifest tool (data class
// `docs`, or one FUSHI doesn't know) keeps that on its row, so a restart or a resume keeps it:
// its own web questions go on the research card, though it stays clean. NULL: none read; else the first
// such read, for the card's header. Additive.
const v28 = `
ALTER TABLE sessions ADD COLUMN private_read TEXT;
`;

// Safeguards §4 step 4 (h1): the process groups a session's commands made, as JSON, so a start after a
// crash ends what they left (src/core/process/tree.ts \`RunProcesses\`).
const v29 = `
ALTER TABLE sessions ADD COLUMN cli_groups TEXT;
`;

// Migration 30 (safeguards §7 step 4): the leftover card (src/core/sessions/leftovers.ts), the process
// groups the last fushid's sessions may have left, listed for the owner at fushid's start when they can't be
// judged. `card_tokens` rebuilt to allow purpose `leftovers`. The card lives in fushid's memory; the groups
// stay on their sessions' rows (`cli_groups`, with when the owner was first asked). Additive: a CHECK list
// that only grows.
const v30 = `
CREATE TABLE card_tokens_v30 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills', 'metrics', 'evals', 'repos', 'upgrade', 'grant', 'knowledge', 'research', 'leftovers')),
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
INSERT INTO card_tokens_v30 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v30 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Migration 31 (skills management, 2026-11-28): a source's last check records a head it skipped quietly
// (its changes touch none of the source's watched paths, src/core/packs/watch.ts), as JSON: `from`, `to`,
// the commits and files between them, when. `/fushi skills` shows it; nothing is offered. Additive: a
// nullable column.
const v31 = `
ALTER TABLE skill_checks ADD COLUMN skipped TEXT CHECK (skipped IS NULL OR json_valid(skipped));
`;

// Migration 32 (CLI version drift, 2026-12-01): each manifest program's record keeps the version its probe
// printed, and the last change (when, and the version, hash and path before it) for \`fushi doctor\`'s
// warning. Additive: nullable columns; an older fushid reads the hash only.
const v32 = `
ALTER TABLE tool_fingerprints ADD COLUMN version TEXT;
ALTER TABLE tool_fingerprints ADD COLUMN changed_at TEXT;
ALTER TABLE tool_fingerprints ADD COLUMN previous TEXT CHECK (previous IS NULL OR json_valid(previous));
`;

// Migration 33 (tool health, owner decision 2026-12-10): each manifest tool's last known health, fushid's
// own verdict (src/core/packs/health.ts): working, likely a FUSHI setup problem (with FUSHI's words for what
// blocked it and the pack fix), failing for a cause FUSHI couldn't see, or unknown; the FUSHI version and
// pack hash it was reached on (a check that passed before an upgrade and fails after it is a regression); the
// last good run; and the blocks seen on good runs (not a cause). Never the tool's output. Additive: a new
// table, which an older fushid ignores.
const v33 = `
CREATE TABLE tool_health (
  tool             TEXT PRIMARY KEY,
  pack             TEXT,
  pack_hash        TEXT,
  fushi_version    TEXT,
  state            TEXT NOT NULL CHECK (state IN ('working', 'setup', 'failing', 'unknown')),
  reason           TEXT CHECK (reason IS NULL OR json_valid(reason)),
  source           TEXT CHECK (source IS NULL OR source IN ('call', 'check', 'diagnosis')),
  since            TEXT NOT NULL,
  checked_at       TEXT,
  last_ok_at       TEXT,
  last_ok_version  TEXT,
  benign           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(benign))
) STRICT;
`;

// Migration 34 (safeguards §4, owner decision 2026-12-11): a clean start after \`/fushi new\`, and fushid's
// own fixed lines read back clean. \`outbox.fixed_line\`: the closed template a row sent
// (src/core/replychecks/fixed.ts), set from the template at write time; NULL for every other row and for rows
// from before it, which mark when read back as before. \`chat_floors\`: per chat, the owner's last
// \`/fushi new\` there: \`floor_at\` its platform time (nothing sent before it is read back into a
// conversation: \`chat_history\`, a quote), \`set_at\` when fushid ran it (no conversation closed by then is
// taken up again). Additive: a column and a table an older fushid ignores.
const v34 = `
ALTER TABLE outbox ADD COLUMN fixed_line TEXT CHECK (fixed_line IS NULL OR fixed_line GLOB '[a-zA-Z]*');
CREATE TABLE chat_floors (
  chat_id   TEXT PRIMARY KEY,
  floor_at  TEXT NOT NULL,
  set_at    TEXT NOT NULL,
  set_by    TEXT NOT NULL
) STRICT;
`;

// Migration 35 (Trust this, owner decision 2026-12-12): when the only things that marked an owner session
// are images or files the owner uploaded in the conversation, the owner may vouch for them on a card, and the
// session goes back to clean. The session's row keeps what marked it by kind (\`outside_kinds\`, JSON: the
// owner's uploads, by message ID and time, and whether anything else marked it; NULL for a row from before,
// which counts as something else) and what the owner trusted (\`outside_trusted\`, JSON: message IDs, who,
// when, the card; never content). \`outside_content\` still only rises (its trigger is unchanged): it says the
// session ever read outside content. A session is marked now when it is set and the session holds a source;
// Trust this empties the sources and kinds, never the column, so a release from before, which reads the
// column alone, still sees a trusted session as marked. \`trust_cards\` keeps each card's pinned uploads and
// outcome, and the card token table takes the \`trust\` purpose. Additive: nullable columns, a new table, the
// token table rebuilt with one more purpose (as migrations 27 and 30 did).
const v35 = `
ALTER TABLE sessions ADD COLUMN outside_kinds TEXT CHECK (outside_kinds IS NULL OR json_valid(outside_kinds));
ALTER TABLE sessions ADD COLUMN outside_trusted TEXT
  CHECK (outside_trusted IS NULL OR (json_valid(outside_trusted) AND json_type(outside_trusted) = 'array'));
CREATE TABLE trust_cards (
  card_id     TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  episode_id  TEXT NOT NULL,
  uploads     TEXT NOT NULL CHECK (json_valid(uploads) AND json_type(uploads) = 'array'),
  status      TEXT NOT NULL CHECK (status IN ('pending', 'trusted', 'refused', 'cancelled')),
  chat_id     TEXT,
  message_id  TEXT,
  created_at  TEXT NOT NULL,
  decided_at  TEXT,
  decided_by  TEXT,
  reason      TEXT
) STRICT;
CREATE INDEX trust_cards_session ON trust_cards (session_id, status);
CREATE TABLE card_tokens_v35 (
  nonce        TEXT PRIMARY KEY CHECK (length(nonce) = 32),
  purpose      TEXT NOT NULL
                 CHECK (purpose IN ('approval', 'stop', 'setup', 'check', 'controls', 'host', 'sticker', 'topic', 'coding', 'skills', 'metrics', 'evals', 'repos', 'upgrade', 'grant', 'knowledge', 'research', 'leftovers', 'trust')),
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
INSERT INTO card_tokens_v35 SELECT nonce, purpose, ref_id, hash, choices, chat_id, message_id, created_at,
  expires_at, used_at, used_by, used_choice FROM card_tokens;
DROP TABLE card_tokens;
ALTER TABLE card_tokens_v35 RENAME TO card_tokens;
CREATE INDEX card_tokens_ref ON card_tokens (purpose, ref_id);
CREATE TRIGGER card_tokens_fixed BEFORE UPDATE OF nonce, purpose, ref_id, hash, choices, chat_id ON card_tokens
  BEGIN SELECT RAISE(ABORT, 'a card token is fixed once issued'); END;
CREATE TRIGGER card_tokens_used_once BEFORE UPDATE OF used_at ON card_tokens
  WHEN OLD.used_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a card token is used once'); END;
`;

// Migration 36 (owner decision 2026-12-13, reversing 2026-11-12's "the model decides in the DM"): the owner's
// DM is one main conversation, and a thread posted there is a conversation of its own. `conversation` names
// which one an episode is (`main`, `thread`; NULL for every other episode: groups, coding sessions, job
// runs and the DM's episodes from before). Neither closes when idle: the main one ends only on `/fushi new`.
// `threadless_at`: when the platform refused to post in the episode's thread (a coding session's or a job
// run's side lane, or a thread conversation); from then on its messages go into the chat itself, labelled.
// Additive: an older release reads them as plain chat episodes.
const v36 = `
ALTER TABLE episodes ADD COLUMN conversation TEXT CHECK (conversation IS NULL OR conversation IN ('main', 'thread'));
ALTER TABLE episodes ADD COLUMN threadless_at TEXT;
CREATE INDEX episodes_conversation ON episodes (chat_id, conversation, status) WHERE conversation IS NOT NULL;
`;

// Migration 37 (owner decision 2026-12-14, safeguards §2.5): the links a conversation knows, which its DM
// replies keep clickable once it read outside content, kept with the session so a restart of fushid keeps
// them (they lived in its memory): the URLs in the owner's own typed messages, the pages it fetched, the
// links fushid's own tools answered with, the URLs a pack tool's successful call opened and the links one
// made. Each as `linkKey` gives it (no query or fragment), with where it came from. Additive: an older
// release never reads it.
const v37 = `
CREATE TABLE session_links (
  session_id  TEXT NOT NULL REFERENCES sessions (session_id),
  link        TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('owner', 'fetched', 'fushid', 'opened', 'created')),
  added_at    TEXT NOT NULL,
  PRIMARY KEY (session_id, link)
) STRICT, WITHOUT ROWID;
`;

// Migration 38 (owner decision 2026-12-15, walkthrough sessions.md): the release a session last ran a turn
// on (`v0.3.45`, or `dev <commit>`), so a conversation resuming on another release is told FUSHI was
// upgraded. NULL for a session from before the column, which then ran on an earlier release. Additive: an
// older release never reads it.
const v38 = `
ALTER TABLE sessions ADD COLUMN fushi_version TEXT;
`;

// Migration 39 (owner decision 2026-12-19, walkthrough coding.md §2.4): a coding session's MR is a draft or
// ready for review, as it asked when it opened it, as it changed it since (`update_mr`), and as the MR watch
// last read it: 1 a draft, 0 ready, NULL not known (an MR recorded before the column, or by hand). Additive:
// a nullable column an older release never reads.
const v39 = `
ALTER TABLE worktrees ADD COLUMN mr_draft INTEGER CHECK (mr_draft IS NULL OR mr_draft IN (0, 1));
`;

// Migration 40 (owner decision 2026-12-19, clean writers step 3): a brief's scope and its widenings.
// `briefs.paths`: the path globs its coding session may change, as JSON (NULL: a brief from before scopes,
// whose session's scope is the whole repo); fixed like the brief's other fields, by a trigger of its own.
// `brief_scope`: the globs the owner's tap on a card added to a brief's scope for one coding session (its
// worktree), each with that approval.
// `worktrees.scope_notice_at`: when a session from before scopes was told its scope is the whole repo
// (once). Additive: an older release never reads them.
const v40 = `
ALTER TABLE briefs ADD COLUMN paths TEXT CHECK (paths IS NULL OR json_valid(paths));
CREATE TRIGGER briefs_paths_fixed BEFORE UPDATE OF paths ON briefs
  BEGIN SELECT RAISE(ABORT, 'a brief''s content is fixed; store a new brief'); END;
CREATE TABLE brief_scope (
  brief_id     TEXT NOT NULL REFERENCES briefs (brief_id),
  worktree_id  TEXT NOT NULL,
  glob         TEXT NOT NULL,
  approval_id  TEXT NOT NULL,
  session_id   TEXT,
  added_at     TEXT NOT NULL,
  PRIMARY KEY (worktree_id, glob)
) STRICT;
ALTER TABLE worktrees ADD COLUMN scope_notice_at TEXT;
`;

// Migration 41 (coding run tools, V4): persist commit SHAs created cleanly through fushid's locked `commit`
// tool so `repo_status` (diff against base / head / staged and log) remembers vouched commits across fushid
// restarts and upgrades without falsely marking clean sessions. Nullable JSON array; older releases ignore it.
const v41 = `
ALTER TABLE worktrees ADD COLUMN clean_commits TEXT
  CHECK (clean_commits IS NULL OR (json_valid(clean_commits) AND json_type(clean_commits) = 'array'));
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: v1 },
  { version: 2, sql: v2 },
  { version: 3, sql: v3 },
  { version: 4, sql: v4 },
  { version: 5, sql: v5 },
  { version: 6, sql: v6 },
  { version: 7, sql: v7 },
  { version: 8, sql: vTopics },
  { version: 9, sql: v9 },
  { version: 10, sql: v10 },
  { version: 11, sql: v11 },
  { version: 12, sql: v12 },
  { version: 13, sql: v13 },
  { version: 14, sql: v14 },
  { version: 15, sql: v15 },
  { version: 16, sql: v16 },
  { version: 17, sql: v17 },
  { version: 18, sql: v18 },
  {
    version: 19,
    sql: v19,
    kind: "expand",
    name: "schema floor, upgrades, release tags, turns kept at a clean shutdown",
    floor: 18,
  },
  { version: 20, sql: v20, kind: "expand", name: "owner sessions' write grants" },
  { version: 21, sql: v21, kind: "expand", name: "memory writes carry their author's mark" },
  { version: 22, sql: v22, kind: "expand", name: "jobs carry the mark of the text that seeded them" },
  { version: 23, sql: v23, kind: "expand", name: "topic entries and people notes carry their author's mark" },
  {
    version: 24,
    sql: v24,
    kind: "expand",
    name: "knowledge read from repos: file hashes, notices, overrides",
  },
  { version: 25, sql: v25, kind: "expand", name: "trusted write grants" },
  { version: 26, sql: v26, kind: "expand", name: "the registry records its chat adapter" },
  { version: 27, sql: v27, kind: "expand", name: "research card tokens" },
  { version: 28, sql: v28, kind: "expand", name: "sessions keep their private reads" },
  { version: 29, sql: v29, kind: "expand", name: "sessions record their commands' process groups" },
  { version: 30, sql: v30, kind: "expand", name: "leftover card tokens" },
  { version: 31, sql: v31, kind: "expand", name: "skills checks record a head skipped quietly" },
  { version: 32, sql: v32, kind: "expand", name: "programs' records keep their version and last change" },
  { version: 33, sql: v33, kind: "expand", name: "tools' health" },
  {
    version: 34,
    sql: v34,
    kind: "expand",
    name: "fixed lines read back clean, and a floor at /fushi new",
  },
  {
    version: 35,
    sql: v35,
    kind: "expand",
    name: "what marked a session by kind, and the owner's Trust this",
  },
  {
    version: 36,
    sql: v36,
    kind: "expand",
    name: "the owner's DM: one main conversation, and threads as conversations",
  },
  { version: 37, sql: v37, kind: "expand", name: "the links a conversation knows" },
  { version: 38, sql: v38, kind: "expand", name: "the release a session last ran on" },
  { version: 39, sql: v39, kind: "expand", name: "a coding session's MR is a draft or ready" },
  { version: 40, sql: v40, kind: "expand", name: "a coding brief's scope and its widenings" },
  { version: 41, sql: v41, kind: "expand", name: "a coding worktree's clean commits" },
];
