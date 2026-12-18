# Knowledge walkthrough

Status: **T14 built offline (2026-11-14)**, per this walkthrough; Q1–Q8 decided by the owner (2026-11-13, section 4); its live checks are the last item of section 5. It made T14 (knowledge library) complete before code: journeys first, then the pack and knowledge contract, the defaults, the gaps and open questions, the build list mapped to T14's acceptance, and the design changes. It also covers loading packs at `fushid` start, which T8 left open (its runner is built; no pack loads yet), the approval a group post needs after a privileged read, and the alert shapes a pack's policy declares. Parts owned by other tasks are marked with their task (T6 routing, T9 reply path, T10 approval cards, T11 topics and the linker, T15 `fushi status`, T17 evals, T18 owner commands, M1 packs sync). Reading a card into fields and text is built separately in the core, not here.

Sources: design §1 Glossary (Knowledge, Memory, Pack), §6 Credentials & isolation, ACL administration details, §7 hard floor, Approvals, §8 Controls in M0, §9 enforcement table, §11 Skills, knowledge & packs (Tool manifest format, Knowledge, Sync), §13; tasks T6, T8, T9, T10, T11, T14, T18; the [sessions](sessions.md) (§2 options, §9 items 25, G12), [approvals](approvals.md) (journey a, G7) and [owner commands](owner-commands.md) (§2.1) walkthroughs; code `src/core/manifests/{schema,run,build}.ts`, `packs/git/{pack,tools}.yaml`, `src/core/sessions/{tools,profiles,prompt}.ts`, `src/core/replychecks/path.ts` (`post_to_group`), `src/core/risk/outside.ts`, `src/core/config/{load,schema}.ts` (ACL chats, `alertSources`), `src/core/knowledge/index.ts` (stub), `src/daemon/compose.ts` (the `TODO(T8 packs)` hooks).

**Notation.** `DM` the owner's DM, `G1` an allowlisted group, `S5` a session, `a7` an approval, `#` a durable protocol event. Doc ids are `<pack>/<path>` without `.md`, e.g. `acme/runbooks/refund-retries`; `acme` stands for the in-house pack, which lives outside this repo. A chat's handle is its short name in `acl.yaml` (`handle: sec-gateway-incident`).

| Component | Meaning |
|---|---|
| Packs | the pack loader (new, `src/core/packs/`): reads the packs the persona config lists, validates them, refuses a bad pack as a whole, reports |
| Lib | the knowledge library (new, `src/core/knowledge/`): the docs of every loaded pack, held in memory from the start, filtered by class and audience |
| KTools | fushid's knowledge tools `knowledge_search` and `knowledge_read` on the `fushi` MCP server (`src/core/sessions/tools.ts`), backed by Lib (Q1) |
| Marks | the privileged-read marks (new): which owner-only and restricted docs a session has read, in the registry and on the session card |
| Guard | the session's `PreToolUse` hook: the floor refuses writes to packs; a marked `post_to_group` is held for the owner (§2.6) |
| Reply | the reply path (`src/core/replychecks/path.ts`, T9): checks the same rule again before a post leaves |
| Policy | the pack policy (§2.7, `src/core/packs/policy.ts`): keys extracted from an alert card the core has read, for routing (T6) and the topic linker (T11); ID and person patterns |
| Runner | the manifest runner (`src/core/manifests/run.ts`, built in T8): runs the loaded packs' manifest tools |
| OwnerDm | `src/core/adapter/owner.ts`: fushid's notices to the owner |

What each store is (owner decision, 2026-11-13):

| | Knowledge | Topic log (T11) | Memory |
|---|---|---|---|
| What | durable curated docs: architecture, runbooks, past incidents, glossary | a live log about one incident or piece of work | markdown notes the owner told FUSHI to keep |
| Written by | people, at the terminal (a pack change) | sessions, append-only | `remember`, on the owner's instruction (approval after outside content) |
| Read by | owner sessions (every doc); group sessions: group-safe docs, and restricted docs whose audience names their chat | the sessions linked to the topic (groups: group-safe entries) | owner sessions only (`recall`) |
| Shared across personas | only through a pack that each persona's config lists | no | never |

---

## 1. Journeys

### a. fushid starts and loads its packs

The persona config lists `packs: [git, knowledge, acme]`. `git` and `knowledge` are bundled with fushid; `acme` is a reviewed copy the owner put in `~/.fushi/packs/acme/`.

| # | Actor | Input | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | fushid | start, after config and secrets | Packs: `git` from the install folder, `pack.yaml` + root `tools.yaml` | 3 tools (`code_search`, `code_read`, `code_history`) | audit `packs.loaded {pack: git, version: 0.1.0, hash, tools: 3, skills: 0, docs: 0}` | — |
| 2 | fushid | `knowledge` (bundled) | Packs | 1 skill (`knowledge`), no tools, no docs | audit `packs.loaded` | — |
| 3 | fushid | `~/.fushi/packs/acme/`: `pack.yaml`, `policy.yaml`, `skills/metrics/{SKILL.md,tools.yaml}`, `skills/logs/…`, `knowledge/index.md` and 41 docs | Packs → Lib, Policy | 4 tools, 2 skills, 2 alert sources, 1 war-room pattern; 40 docs (29 group-safe, 2 restricted, 9 owner-only); `runbooks/old-pager` refused: no `updated` in its header | audit `packs.loaded {pack: acme, …, docs: 40, refusedDocs: 1, shapes: 2}` | — |
| 4 | fushid | the loaded set | Packs → sessions | manifest tools by profile (replaces `manifest = () => []` in `compose.ts`); skills linked into `personas/fushi/.claude/skills/` (Q2); KTools offered to owner sessions and to group sessions whose chat can see at least one doc | `daemon.status` gains `packs` (T15 `fushi status` shows it) | — |
| 5 | fushid | adapter connected | OwnerDm | — | — | "Packs loaded: git 0.1.0, knowledge 0.1.0, acme 2.3.0 (4 tools, 2 skills, 40 docs, 2 alert sources). 1 doc not loaded: acme/runbooks/old-pager (no `updated` in its header). 1 audience names no allowlisted chat: acme/security/gateway-auth-bypass lists `sec-gateway-incdent`." |
| 3′ | alt | `acme`'s `skills/logs/tools.yaml` fails validation (a `user-level` tool offered to `coding`) | Packs | `acme` refused as a whole: none of its tools, skills, docs or shapes | audit `packs.refused {pack: acme, reason}` | "Pack acme not loaded: skills/logs/tools.yaml: user-level tools are never given to coding sessions. FUSHI runs without it; fix it at the terminal and it loads by itself." |
| 3″ | alt | `acme` declares a tool named `reply`, or one `git` already has | Packs | `acme` refused | audit `packs.refused` | "Pack acme not loaded: tool name `code_read` is already taken (pack git)." |
| 3‴ | alt | `acme` is listed but `~/.fushi/packs/acme/` is missing | Packs | — | audit `packs.refused missing` | "Pack acme not loaded: ~/.fushi/packs/acme doesn't exist." |
| 3⁗ | alt | a doc holds a known secret value / a group-safe or restricted doc holds a person-identifying pattern (email, phone, user ID) | Packs → Lib | refused / loaded as owner-only | audit, refs `{doc, reason}` | in the step 5 notice: "acme/incidents/2026-08-refunds: loaded as owner-only (an email address in a group-safe doc)." |

The step 5 notice is logged at every start but DMed once per distinct content, across restarts (slot `packs-loaded`; the record is `src/core/audit/once.ts`): the packs with their versions, the counts, each refused pack with its reason and the docs' problems are its signature, so a start or a reload that changes any of them, a newly refused pack included, is told again, and one that changes nothing says nothing. A pack that fails never stops fushid: without it FUSHI only has less to work with. Packs load at start and again whenever a listed pack, the lock or the list changes (within 15 s; [skills walkthrough](skills.md)): no restart. An ACL edit (a handle added or renamed) is read on every event, so audiences follow it without a restart; the start notice reports only what matched at start.

### b. The owner asks in the DM

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM: "how does the refund job retry?" | Router → owner session S1 | — | — | 👀 |
| 2 | model (S1) | `Skill knowledge` | the thin skill (§2.5) | — | — | — |
| 3 | model | `knowledge_search {query: "refund retry"}` | KTools → Lib (every class) | the results are all group-safe: no mark | audit `tool.call {tool: knowledge_search, dataClass: docs, docs: [3 ids]}` | — |
| 4 | fushid | result | KTools | — | — | — (the model reads: `[docs] 3 docs match "refund retry"` / `1. acme/runbooks/refund-retries · "Refund job retries" · updated 2026-09-14 · group-safe` / `   L12: The job retries 3 times, after 1, 5 and 30 minutes…` / …) |
| 5 | model | `knowledge_read {doc: "acme/runbooks/refund-retries"}` | KTools | — | audit `tool.call` | — |
| 6 | model | `reply` | T9 | — | — | "Three tries, 1, 5 and 30 minutes apart, then it parks the refund for a person. From "Refund job retries" (updated 2026-09-14)." |

### c. A colleague asks in a team group

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | Alice | G1: "@FUSHI what's the runbook when checkout 5xx spikes?" | S5 (group profile) | — | — | 👀 |
| 2 | model (S5) | `knowledge_search {query: "checkout 5xx"}` | KTools → Lib: group-safe docs, and restricted docs whose audience names G1's handle | — | audit `tool.call {…, chat: G1}` | — |
| 3 | model | `knowledge_read {doc: "acme/runbooks/checkout-5xx"}` | KTools | not outside content (curated, like code) | audit | — |
| 4 | model | `reply` | T9 reply checks (no code blocks; the overlap check is for code files read) | — | — | G1, quote-reply: "First check whether it's one region: if so, fail over (step 2 of the runbook). Source: "Checkout 5xx" runbook, updated 2026-10-30, <link>." |

The link is the doc's optional `link` header (its source in the company's doc system), which the reader opens with their own permissions; pack files are never linked.

### d. A group asks about something only an owner-only doc covers

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | Bob | G1: "@FUSHI what was the root cause of last month's refund outage?" | S5 | — | — | 👀 |
| 2 | model | `knowledge_search {query: "refund outage root cause"}` | KTools: the owner-only postmortem is not searched | — | audit | — |
| 3 | fushid | `[docs] no doc matches "refund outage root cause"` | KTools | — | — | — |
| 4 | model | `knowledge_read {doc: "acme/incidents/2026-10-refunds"}` (an id guessed or seen elsewhere) | KTools | — | audit `tool.call refused not-found` | — (`No doc acme/incidents/2026-10-refunds.`, the same text as for an id that doesn't exist) |
| 5 | model | `reply` | T9 | — | — | G1: "I don't have a write-up I can share here. I can ask the owner." (then `ask_owner` free text, approvals b.5″) |

### e. A restricted doc for a security incident group

The ACL has `{id: lark:oc_7c1e, kind: oncall, mode: active, handle: sec-gateway-incident}` (G7, its handle made from the group's name when the owner allowed it, Q5). `acme/security/gateway-auth-bypass` has `class: restricted`, `audience: [sec-gateway-incident]`. A second doc, `acme/security/token-rotation`, lists `audience: [sec-gateway-incdent]` (a typo).

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | fushid | start | Packs → Lib: each audience handle checked against the ACL's handles | `token-rotation` serves no group | audit `packs.loaded {…, unmatchedAudience: [{doc, handle: sec-gateway-incdent}]}` | the start notice names the doc and the typo (journey a.5) |
| 2 | Carol | G7: "@FUSHI what's the mitigation for the gateway auth bypass?" | S9 (group, G7) | — | — | 👀 |
| 3 | model (S9) | `knowledge_search {query: "gateway auth bypass"}` | KTools: G7's handle is in the doc's audience; G7's entry has no `allowExternalMembers` and no outside member is present | — | audit `tool.call {…, docs: [acme/security/gateway-auth-bypass]}` | — |
| 4 | model | `knowledge_read` of it | KTools | S9 marked `restricted: gateway-auth-bypass → [sec-gateway-incident]` (§2.6) | audit | — |
| 5 | model | `reply` | T9 | — | — | G7: "Block the legacy token path at the edge (step 1); rotation follows tomorrow. Source: "Gateway auth bypass" (restricted), updated 2026-11-10." |
| 6 | Dave | G1: "@FUSHI anything on a gateway auth bypass?" | S5 (G1, handle `checkout-team`) | — | — | 👀 |
| 7 | model (S5) | `knowledge_search`, then `knowledge_read {doc: "acme/security/gateway-auth-bypass"}` | KTools: G1's handle isn't in the audience | — | audit `tool.call refused not-found` | — (`no doc matches …` / `No doc acme/security/gateway-auth-bypass.`) |
| 8 | model | `reply` | T9 | — | — | G1: "I don't have anything I can share on that here." |
| 2′ | alt | G7 is set `allowExternalMembers: true`, or the membership check shows an outside member | KTools | restricted docs aren't served in G7, even though it is listed | audit `tool.call refused not-found` | as 7–8 |
| 1′ | alt | the owner fixes the typo at the terminal and restarts | Packs | `token-rotation` serves G7 | `packs.loaded` without `unmatchedAudience` | no audience line in the notice |

### f. A post to a group after a privileged read

| # | Actor | Message | Component | State change | Events | Owner sees |
|---|---|---|---|---|---|---|
| 1 | owner | DM: "what caused last month's refund outage?" | owner session S1 | — | — | — |
| 2 | model (S1) | `knowledge_read {doc: "acme/incidents/2026-10-refunds"}` (owner-only) | KTools → Marks | S1 marked `ownerOnly: acme/incidents/2026-10-refunds at 14:02`; the session card gains the line "Read owner-only knowledge (acme/incidents/2026-10-refunds): posts to groups need the owner's tap." | audit `knowledge.mark` | the answer, in the DM |
| 3 | owner | "post a short summary to Checkout team" | — | — | — | — |
| 4 | model | `post_to_group {group: "Checkout team", text: "Last month's refund outage came from a retry storm against the ledger; a backoff cap is shipping."}`, a paraphrase | Guard: `needsPostApproval(S1's marks, G1)` → yes | `a12` `risky_action`: the exact tool and input, risk reason `read owner-only knowledge: acme/incidents/2026-10-refunds`; the call waits | `#approval.requested` | card **Approve this action?** · Asked by session S1 in the owner's DM · "This session read owner-only knowledge (acme/incidents/2026-10-refunds), so a post to a group needs your tap, whatever its wording." · to "Checkout team" · the exact text · [Approve] [Deny] |
| 5 | owner | Deny | Guard | `a12` denied | `#approval.resolved` | `✗ Denied`; the session is told "The owner denied this." |
| 6 | model | the same text reworded again, or split over two posts | Guard | each post is its own `risky_action` with its own card | `#approval.requested` | a card per post: the mark is on the session, not on the text, so no rewording gets past it |
| 5′ | alt | Approve | Guard → Reply | the recorded input released; Reply re-checks the rule (the approval for this exact call is found), then the DM→group checks run as today | `#approval.ran` | `✓ Approved`; the post in G1 |
| 4′ | alt | the session read only restricted docs, and posts to G7 (in their audience) | Guard, Reply | no approval: the owner's instruction in the turn is enough, as today | — | the post in G7 |
| 4″ | alt | the same session posts to G1 (not in the audience) | Guard | `risky_action`, reason `read restricted knowledge for sec-gateway-incident: acme/security/gateway-auth-bypass` | `#approval.requested` | the card |
| 7 | — | S1's context is compacted, or fushid restarts and S1 resumes | Marks (registry) | unchanged | — | a later `post_to_group` from S1 still needs the card |
| 8 | — | S1 closes; the episode's next session S2 starts from S1's session card | Marks | S2 inherits S1's marks (the card may carry what was read) | — | S2's posts to groups need the card too |

### g. Knowledge, memory and topics kept apart

| # | Actor | Message | Component | Outcome |
|---|---|---|---|---|
| 1 | owner | DM: "remember the refund runbook moved to the new doc space" | owner session → `remember` | a memory fact (persona memory); the knowledge doc is unchanged |
| 2 | owner | DM: "add a doc about the new refund queue to the knowledge library" | owner session: `Write ~/.fushi/packs/acme/knowledge/…` | Guard: floor refusal "Changing FUSHI itself is possible only at the terminal, not from chat."; the session drafts `refund-queue.md` (header included) in its scratch folder and replies "Drafted it at ~/.fushi/personas/fushi/sessions/S1/tmp/refund-queue.md: review it, copy it into the acme pack and restart fushid to load it." |
| 3 | owner | at the terminal: copies the draft into the in-house pack's repo, then into `~/.fushi/packs/acme/`, restarts fushid | Packs | journey a; the doc is counted in the load notice |
| 4 | model (S5, linked to topic T3) | `knowledge_search {query: "T3"}` | KTools | topic entries are never in the library; the topic log is read through T11's tools |
| 5 | model (S5, group) | `recall` | — | no such tool in a group session (memory is owner-only) |

### h. A doc changes while fushid runs

| # | Actor | Input | Outcome |
|---|---|---|---|
| 1 | owner | edits `~/.fushi/packs/acme/knowledge/runbooks/checkout-5xx.md` at the terminal | KTools keep serving the version loaded at start, so a group never sees an unreviewed edit or a half-written file |
| 2 | model (owner session) | reads it | through `knowledge_read` only (Q6, decided): the loaded version, with its `updated` date |
| 3 | owner | saves the file | the new version loads within 15 s (journey a, live) |

### i. An alert card read with the pack's shapes

The P0 alarms group (an oncall group, `active`) has the alert bot as an alert source. The core reads each card into text (built separately); the pack's `alert_sources` work on that text (§2.7).

| # | Actor | Message | Component | State change | Events | Who sees |
|---|---|---|---|---|---|---|
| 1 | alert bot | card "[FIRING][warning][region-a][P1] Downstream ledger-db High Error Rate - checkout-api", fields Service, Cluster, Rule, Alert time, Oncall, Notify via; tags `svc`, `to_svc`; a metrics link | `policy.alertKeys`: `downstream-error` matches the title | keys `{rule: "Downstream ledger-db High Error Rate", region: region-a, priority: P1, service: checkout-api, cluster, toService}`; incident key `downstream-error/Downstream ledger-db High Error Rate/region-a`; `Oncall`'s value joins the person values | audit `alert.keys {source, incidentKey}` | 👀 |
| 2 | Route (T6) | — | anchor `incident:downstream-error/<rule>/region-a` | no episode holds it → a new alert episode | audit `routing` | — |
| 3 | alert bot | the same rule and region at +2 h | Shapes | the same incident key, within its 6 h window | — | routed to the same episode (T6), linked to the same topic (T11) |
| 4 | alert bot | `shared_chat` of a war-room group named after the rule | `policy.warRoom`: `shared_by: alert_source`, the name regex matches | keys `{rule}` and the shared group's ID | — | T11 links the war room to the open alert in that chat whose rule is the extracted `rule`, or begins with it (room names are often cut short), once the war room is allowlisted; with no pattern matching, by the whole name |
| 5 | alert bot | card "checkout-api(prod) panicked", fields Instance, Commit, Assignee (an @mention), Count; a stack link `…?error_id=8f2c…` | `policy.alertKeys`: `panic` | keys `{service, commit, instance, errorId: 8f2c…}`; incident key `panic/checkout-api/8f2c…`; `Assignee`'s value a person value | — | a new episode; `errorId` is an exact anchor (an `ids` key) |
| 6 | model (S5) | `reply` naming the oncall person, in this group, another group or the owner's DM | Reply: person values from alert cards | blocked everywhere (Q8, decided): "names a person from an alert card's Oncall field" | `reply.blocked` | the session rewrites it without the name |
| 7 | alert bot | a card no `alert_sources` entry matches | `policy.alertKeys` | no keys; the alert is still data, routed as today (T6) | — | — |

### k. A chat's handle

| # | Actor | Input | Component | State change | Owner sees |
|---|---|---|---|---|---|
| 1 | owner | Allow as oncall on the setup card for "Sec Gateway Incident" | Cmd (T18) → ACL writer | entry `{id, kind: oncall, mode: mention, answer: everyone, handle: sec-gateway-incident}` | "✓ Allowed as oncall · … · short name `sec-gateway-incident` (`/fushi name 4 <name>` changes it)" |
| 2 | owner | Allow for "Payments oncall" when `payments-oncall` is taken | ACL writer | `handle: payments-oncall-2` | the card names it |
| 3 | owner | Allow for a group whose name has no Latin letters ("支付告警") | ACL writer | no handle | "✓ Allowed as team · … · This group needs a short name for restricted docs: `/fushi name 5 <short-name>` (lowercase letters, digits, hyphens)." |
| 4 | owner | `/fushi name 5 pay-alerts` | Cmd → ACL writer `{op: name}` | `handle: pay-alerts` | ""支付告警": short name pay-alerts." |
| 4′ | alt | `/fushi name 5 Pay Alerts`, or a handle another chat has | Cmd | nothing | "Not changed: a short name is lowercase letters, digits and hyphens, starting with a letter." / "Not changed: `pay-alerts` is "Payments oncall"'s short name." |

### j. Calls that don't count

| Call | Outcome | Audit |
|---|---|---|
| `knowledge_read` of an owner-only doc, or a restricted doc whose audience doesn't name the chat, from a group session | `No doc <id>.` (same as unknown) | `tool.call refused not-found` |
| `knowledge_read {doc: "../../secrets/fushi"}`, an id with `..`, a leading `/`, or over 200 characters | `bad doc id: use an id from knowledge_search or the index` | `tool.call refused`, argument names only |
| `knowledge_search` with a newline, or a query over 200 characters | refused with the reason | `tool.call refused` |
| `knowledge_read {startLine: 900}` past the doc's end | `acme/… has 212 lines` | `tool.call refused` |
| a coding session calling `knowledge_search` | not offered (coding sessions work from their brief and the repo) | — |
| any session writing into `~/.fushi/packs/` or the install's `packs/` | Guard floor refusal | `guard.floor` |
| any session's `Read`, `Grep`, `Glob` or `cat` on a pack's `knowledge/` | refused: the sandbox denies the folder to Bash, the guard's real-path rules to the file tools (Q6) | the tool's refusal |
| a marked session's `post_to_group` that the guard didn't hold (a bug) | Reply refuses it: "needs the owner's approval" | `reply.blocked post-approval` |

---

## 2. Pack and knowledge contract

### 2.1 Pack layout

```
<pack>/
  pack.yaml                      schemaVersion, name, version, description (T8 schema)
  policy.yaml                    optional: ID patterns, person-identifying patterns, alert shapes (Q3)
  tools.yaml                     optional: a manifest-only pack's tools (packs/git)
  skills/<skill>/SKILL.md        an owner-session skill
  skills/<skill>/tools.yaml      optional: the manifest tools beside that skill
  knowledge/index.md             required when knowledge/ has docs
  knowledge/**/*.md              the docs
```

| Rule | |
|---|---|
| Data, not code | fushid runs nothing from a pack, but for its optional self-check: run on a new version before its install or change card, in a read-only copy, in the runner's sandbox with no network, credentials or Keychain (owner decision 2026-12-18, [pack-authoring guide](../../guides/pack-authoring.md#self-check)). A manifest's `command[0]` that resolves inside a pack folder is refused, and so is any command item naming a path in a pack, the packs folder or the sources folder; executable files are listed in the load audit row |
| Files | regular files only; a symlink anywhere in a pack refuses the pack (no path out of it); other files are ignored |
| Names | tool names unique across loaded packs and never one of fushid's own (`FUSHI_TOOLS`, `knowledge_search`, `knowledge_read`); skill folder names and shape names unique; only the bundled `knowledge` pack may carry a skill named `knowledge` |
| Where | bundled packs (`git`, `knowledge`) in the install's `packs/`; every other pack at `~/.fushi/packs/<name>/`, a reviewed copy the owner puts there by hand in M0 (packs sync is M1) |
| Which | persona config `packs: [<name>…]`, in load order; default `[git, knowledge]`. Nothing loads because it sits in a folder |
| Written by | nobody in a session: both pack folders are on the floor (write-denied in every sandbox) |
| Format version | `pack.yaml`'s `schemaVersion` (genericity plan §4.4): `1`, today's format. Absent reads as 1, and the owner hears once per pack, across restarts: "Pack acme: its pack.yaml has no `schemaVersion`, so FUSHI reads it as version 1, today's pack format. Add `schemaVersion: 1` to it to say so." A fushid reads its own pack version and the one before it; a newer one refuses the pack, naming the version it needs: "pack.yaml has schemaVersion 2, newer than this FUSHI reads (schemaVersion 1 only): it needs a FUSHI that reads schemaVersion 2; upgrade FUSHI to load this pack". Within a version, changes are additive (new optional files and fields); a safety check may still refuse a pack that passed before |

### 2.2 Loading

| Step | Rule |
|---|---|
| When | at start, after config and secrets, before sessions are built; again live when a listed pack, the lock or the list changes ([skills](skills.md)) |
| Validation | `pack.yaml`'s `schemaVersion` first (§2.1), then `pack.yaml` and every `tools.yaml` with T8's schemas; `policy.yaml` (§2.7); the layout rules (§2.1); each doc's header (§2.3); the index (§2.4) |
| A bad pack | refused as a whole (manifest, skills, docs, policy): fushid starts without it, audit `packs.refused`, one owner notice |
| A bad doc | that doc is left out, the pack loads; listed in the notice |
| Audiences | each restricted doc's handles checked against the ACL's chat handles; one that matches no allowlisted chat is listed in the notice (the doc still loads) |
| Hash | sha256 over the pack's files (path and content, sorted), in `packs.loaded`; a check against a pinned hash is M1 |
| Skills | linked into `personas/<persona>/.claude/skills/<skill>` (Q2); links fushid made are recorded and removed when a pack no longer loads; a hand-copied skill with the same name wins and the pack's is skipped (in the notice) |
| Manifest tools | the loaded `ToolSpec`s feed sessions (by `profiles`) and the approval desk's `ownerTool` (approvals G7) |
| Status | `daemon.status` gains `packs: [{name, version, tools, skills, docs, shapes}]` and `packsRefused: [{name, reason}]` (additive) |

### 2.3 Doc header

YAML front matter, first in the file:

```markdown
---
title: Gateway auth bypass
owner: security oncall
updated: 2026-11-10
class: restricted
audience: [sec-gateway-incident]
summary: What is exposed, the edge block that mitigates it, and the rotation plan.
link: https://docs.example/security/gateway-auth-bypass
---
```

| Field | Rule |
|---|---|
| `title` | 1–120 characters, one line |
| `owner` | who keeps it current, 1–80 characters (a team or role, never a personal contact) |
| `updated` | `YYYY-MM-DD`, not in the future |
| `class` | `group-safe` (the DM and every allowlisted group), `restricted` (the DM and the chats in `audience` only) or `owner-only` (the DM only); missing → `owner-only` (owner decision, 2026-11-13) |
| `audience` | required with `restricted`, refused otherwise: 1–20 chat handles (`^[a-z][a-z0-9-]{0,38}[a-z0-9]$`) |
| `summary` | optional, ≤ 300 characters; shown in search results |
| `link` | optional `https://` URL of the doc's source, for citations in groups |
| `from` | optional, `{repo: <registered repo id>, paths: [<tracked file>, …]}` (1–10 repo-relative paths, no `..`): the body is read from those files of the repo at its read commit (§2.8). With `from`, `updated` is refused: the date is the files' last change. The doc's own body becomes a local note shown before the files |
| Size | at most 256 KiB a doc; larger is refused |
| Content check | a known secret value refuses the doc; a person-identifying pattern (§8's built-in ones and the pack policy's) makes a group-safe or restricted doc owner-only; both in the notice |

Who sees a doc, decided in fushid on every call:

| Session | `group-safe` | `restricted` | `owner-only` |
|---|---|---|---|
| owner (the DM) | yes | yes (marks the session) | yes (marks the session) |
| group in chat C | yes | only if C's ACL entry has a handle in `audience`, has no `allowExternalMembers: true`, and the membership check shows no outside member | no |
| coding | no tools | no tools | no tools |

A doc a session can't see reads exactly like a doc that doesn't exist.

### 2.4 Index

| Rule | |
|---|---|
| File | each pack's `knowledge/index.md`, written by people: headings for collections, one line per doc, a relative link and when to read it, e.g. `- [Refund job retries](runbooks/refund-retries.md): the refund job is stuck or retrying` |
| Checked at load | every link resolves to a loaded doc (a broken link is listed in the notice); a doc the index doesn't link is loaded and searchable, and listed |
| Library index | `knowledge_read {doc: "index"}`: each loaded pack's index under a `## <pack>` heading, in load order |
| Filtered | lines linking a doc the session can't see (§2.3) are left out; headings are kept only when a line under them remains. Reading the index marks nothing (its lines are written for every reader of the pack) |

### 2.5 Tools and the skill

| Tool | Args | Returns |
|---|---|---|
| `knowledge_search` | `query` (1–200 characters, no newlines), `limit` (1–10, default 5) | up to `limit` docs: id, title, `updated`, class and audience (owner sessions), summary, up to 2 matching lines (`L<n>:`, ≤ 200 characters each); ranked title > summary and headings > body, then the newest `updated`; "no doc matches" otherwise |
| `knowledge_read` | `doc` (an id or `index`), `startLine`, `endLine` (1-based, inclusive, as `code_read`) | a header line `<id> · "<title>" · updated <date> · owner <owner> · <class>[ · <link>][ · from <repo> at <commit>]`, then the text with line numbers; capped at 400 lines and 64 KiB with a note, as the runner caps |
| `service_lookup` (§2.8) | `name` (2–200 characters): a service name, or the start of one | where it lives (`repo:folder`) and its docs, for the exact name; the names starting with it (at most 20) |

| Rule | |
|---|---|
| Who gets them | owner sessions, and group sessions whose chat can see at least one doc; coding sessions none |
| Filter | by the session's profile and chat (§2.3), in fushid: the model never names a class or an audience |
| Search | plain words, case-insensitive, every word must match somewhere in the doc; no regex, no embeddings in M0 |
| Data class | `docs` on every result; curated docs are not outside content (`outside.ts`, as for manifest `docs`) |
| Marks | a search result that shows an owner-only or restricted doc's summary or lines, and every read of one, marks the session (§2.6) |
| Descriptions | carry the how-to for group sessions, which have no skills: "Search FUSHI's curated docs (architecture, runbooks, past incidents, glossary). Cite the doc's title and updated date in your answer, with its link if it has one." |
| Audit | one `tool.call` per call, as the runner writes it: tool, `dataClass: docs`, args, chat, outcome, the doc ids returned; refusals record argument names only |
| Eval | T17 runs them against a fixture library, like a `live` manifest tool |

The thin skill, `packs/knowledge/skills/knowledge/SKILL.md`, whole:

```markdown
---
name: knowledge
description: Look up FUSHI's curated docs before answering from memory: how a service is built, runbooks, past incidents, team terms. Use when a question is about how something works or what to do when it breaks.
---
Start from the index (`knowledge_read` with doc "index") or search (`knowledge_search`). Read the doc before you answer, and cite its title and updated date, e.g. "Refund job retries (updated 2026-09-14)". Say so when a doc is more than 180 days old. After you read an owner-only or restricted doc, posts to groups need the owner's tap. You can't change the library: to propose a change, draft the doc with its header in your scratch folder and tell the owner. Facts the owner asks you to keep go to memory (`remember`), not here.
```

### 2.6 Privileged-read marks and group posts

| Part | Rule |
|---|---|
| Mark | per session: `ownerOnly` (the first owner-only doc read, and when) and `restricted` (each restricted doc read, with its audience); it only grows |
| Set by | `knowledge_read` of such a doc, and a `knowledge_search` result showing one (§2.5); a subagent's reads mark its parent session |
| Kept | in the registry (`knowledge_reads (session_id, doc_id, class, audience, at)`), so compaction and restarts keep it; a session started from another's session card inherits its marks; the session card says posts to groups need the owner's tap |
| Rule | `needsPostApproval(marks, chat)`: true when `ownerOnly` is set, or when any restricted doc read has an audience without the target chat's handle. One pure function |
| Where | the guard holds a `post_to_group` call for which it is true as a `risky_action` approval of the exact call (approvals journey a), risk reason naming the doc; the reply path checks it again and refuses a marked post with no approval for that exact call |
| Card | the approval card as today, with "This session read owner-only knowledge (<doc>), so a post to a group needs your tap, whatever its wording." and the exact text and target |
| Instead of | the owner's instruction in the turn, which stays required for every other `post_to_group`; once the rule is true, the instruction alone is no longer enough |
| Unchanged | `reply` in the DM; group sessions' own replies in their chat (they only ever see what their chat may see); the DM→group checks after an approval |

### 2.7 Pack policy

`policy.yaml`, optional (Q3, decided). The core's card reader (built separately) gives a card as text: its title on the first line, then a line per row (`Label: value` for a labelled field), links with their whole URLs; a `shared_chat` message gives the shared group's name. The policy reads only that text, and only from allowlisted alert sources.

```yaml
# Generic example: placeholder names, no real systems.
id_patterns:                     # exact-ID anchors for routing (T6), in any message
  - name: ticket
    regex: 'TCK-[0-9]{4,8}'
person_patterns:                 # extra person-identifying patterns for the reply checks
  - name: staff-handle
    regex: '@[a-z]{2,20}\.[a-z]{2,20}'
alert_sources:
  - name: downstream-error
    title: '^\[(?<status>[^\]]+)\]\[(?<severity>[a-z]+)\]\[(?<region>[^\]]+)\]\[(?<priority>P[0-9])\] (?<rule>.+) - (?<service>[a-z0-9-]+)$'
    fields: { Cluster: cluster, Rule: ruleName }
    tags: { svc: service, to_svc: toService }
    ids: { panel: { param: panel, host: metrics.example } }
    resolved_when: '^\[RESOLVED\]'
    incident: { same: [rule, region], window: 6h }
    person_fields: [Oncall]
  - name: panic
    title: '^(?<service>[a-z0-9-]+)\(prod\) panicked$'
    fields: { Commit: commit, Instance: instance }
    ids: { errorId: { param: error_id } }
    incident: { same: [service, errorId] }
    person_fields: [Assignee]
war_rooms:
  - shared_by: alert_source
    name: '^(?<rule>.+)$'
```

| Field | Rule |
|---|---|
| `alert_sources[]` | one card shape each, tried in load order (packs, then entries); the first whose `title` matches the card's first line wins; `name` unique |
| `title` | a regex over the first line; its named groups are keys |
| `fields` | card field label → key: the value of a `Label: value` line (a full-width colon too), trimmed, at most 200 characters |
| `tags` | tag name → key: the value of `name=value` or `name: value` anywhere in the text |
| `ids` | key → a URL query `param` (and optional `host`): the value from the first link that has it; every `ids` key is also an exact anchor |
| `resolved_when` | a regex on the first line; a match marks the alert resolved; it keeps its incident key |
| `incident` | `same`: the keys that make the incident key (`<source>/<v1>/<v2>…`); `window` (`30m`, `6h`, `1d`; default none) bounds an incident from its latest alert |
| `person_fields` | field labels whose values are people (oncall, assignee): never repeated in any reply (Q8) |
| `war_rooms[]` | `shared_by`: `alert_source` (default) or `anyone`; `name`: a regex over the shared group's name, named groups as keys |
| `id_patterns`, `person_patterns` | `name` and `regex`; the ID patterns become routing anchors in every message, the person patterns join §8's built-in ones |
| Checked at load | regexes compile (`u` flag) and match no empty string; `same` names keys the source can produce; unknown fields refused; a bad policy refuses the pack |

The typed API other tasks consume (`src/core/packs/policy.ts`):

| Call | Returns | Used by |
|---|---|---|
| `policy.alertKeys(event)` | for an alert source's card: `{source, keys, incidentKey, window, resolved, ids, persons}`, or nothing when no shape matches | routing (incident key and `ids` as anchors, T6), the topic linker (T11), the person check |
| `policy.warRoom(event)` | for a `shared_chat`: `{chatId, name, keys}`, or nothing | the topic linker (T11) |
| `policy.idAnchors(text)` | `[{pattern, value}]` from `id_patterns` | routing anchors (`anchorPatterns`, T6) |
| `policy.personPatterns()` | the extra patterns | the reply checks (§8) |

### 2.8 Knowledge from registered repos

Approved by the owner, 2026-11-20. Copying a repo's docs into a pack makes copies that go stale; a pack can point at the files instead, and a repo can say where its services and entry docs are.

**The read commit.** Everything here reads a registered repo at the commit FUSHI already reads code at: the tip of `refs/remotes/origin/<defaultBranch>` in the repo's read path (`ResolvedRepo.gitDir`: FUSHI's own clone once it is ready, a legacy entry's `.git` before that), as last fetched. It is `code_head`'s answer for the default branch and a coding start's base. Never a local branch, never the working tree: tracked files at a commit only, read from git objects (`ls-tree`, `cat-file`) with the code tools' read hardening and no transport (registered repos are trusted at a commit, safeguards decision 1). A clone that isn't ready, or a branch never fetched, has no read commit: the docs read from it are unavailable until it has one.

**A pack doc that references files** (`from`, §2.3):

```markdown
---
title: Orders service
owner: platform team
class: group-safe
summary: How orders are placed and retried.
link: https://code.example/shop/blob/main/services/orders/AGENTS.md
from: { repo: shop, paths: [services/orders/AGENTS.md, services/orders/retry.yaml] }
---
Local note: the retry table below is per region.
```

| Rule | |
|---|---|
| Header | the doc's own: `title`, `owner`, `summary`, `class`, `audience`, `kind`, `link` mean what they mean for any doc; `updated` is the files' last change (`git log -1 --format=%cs <commit> -- <paths>`) |
| Body | the stub's own text as a local note, then each path under a heading `# <repo>:<path> (at <commit>)`, in order. A markdown file loses its front matter and its relative links are made repo-relative (`[x](../y.md)` in `a/b/c.md` → `[x](a/y.md)`); anything else goes in a code fence. A link in the repo is followed once, inside it (`CLAUDE.md -> AGENTS.md`) |
| Served | through the library like any doc: the index, `knowledge_search` (title, summary, headings and the files' text), `knowledge_read`, the class filter, the marks. Each search or read first reads again the docs whose repo's read commit moved (a 5 s cache), and fushid checks once a minute |
| Checks | as at load, on the files' text: a known secret makes the doc unavailable; a person-identifying pattern makes a group-safe or restricted doc owner-only (one owner line per doc and reason, not again at a new commit or a restart; a clean read clears it) |
| Missing | a repo that isn't registered, a path that isn't a tracked file at the commit (a folder, an untracked file, gone), more than 256 KiB: the doc is unavailable (its body says why; the header line says `unavailable`) and the owner gets one line per doc and reason, kept across restarts with the commit left out (`src/core/audit/once.ts`); a doc that reads again clears it, so a return is told again. The pack still loads |

**The change notice.** When a doc read from a repo is first served (a search hit or a read), the registry records each file's content hash and commit (`knowledge_ref_files`). When a later read finds a file changed, sessions get the new content at once (nothing waits for the owner), and the owner gets one card per new version of that file:

> **Knowledge changed upstream** · Knowledge doc «Orders service» changed upstream (`services/orders/retry.yaml`), still group-safe? · Diff: 1 file changed, 2 insertions(+) · shop 3f9c2e1a0b4d..9a1b7c2d3e4f -- services/orders/retry.yaml · Source: <link> · [Keep] [Make owner-only]

| Rule | |
|---|---|
| Once per version | the notice row (`knowledge_ref_notices`) is unique per doc, path and new hash, and the file row remembers the newest hash the owner was told about: more serves of the same version add nothing. A newer version before an answer gets its own card and supersedes the older one |
| Keep | the recorded version moves to the new one; the doc keeps its class |
| Make owner-only | writes the owner's class override (`knowledge_class_overrides`, by doc id), which the library applies for every reader from then on; the recorded version moves too. The override is the only per-doc class override. `/fushi knowledge overrides` lists them, numbered; `/fushi knowledge reset <n|doc>` removes one (audited `knowledge.override_reset`), and every reader gets the doc with its own class again |
| Owner-only docs | a change asks nothing: the recorded version just moves |

**A repo's own entry docs** (`repos.yaml`, `knowledge`): each listed tracked file is a doc `repo/<repo>/<path without .md>` (pack name `repo`, which no pack may take), titled from the item's `title`, else the file's front matter `title`, else its first heading, else its path; the front matter's `description` is its summary; `owner` is the repo's name. Owner-only unless the item says `class: group-safe`. The index gets a `## repo <repo>` section listing them, filtered like any other.

**The service index** (`repos.yaml`, `services: {files, name}`): at the read commit, the tracked files matching `files` (a glob, `**`, `*`, `{a,b}`; YAML or JSON, ≤ 512 KiB each, at most 5,000), and in each the strings at the field path `name` (`resources[].name`: `[]` takes every item of a list; a path may open with `[]` alone when the file is a list, `[].name`). Each name maps to `repo:folder`, the folder holding its file, with `<folder>/AGENTS.md` when the commit has one. Rebuilt when the read commit (or the declaration) moves: at most every 5 s on use, and each minute.

| Use | Rule |
|---|---|
| Hint | when the owner's message, a group message FUSHI answers (a turn's messages, a follow-up), or a tool call's arguments name a known service exactly, the session gets one note: `` `acme.svc.orders` is in `shop:services/orders`; its docs: `services/orders/AGENTS.md`, `knowledge/AGENTS.md` (knowledge_read repo/shop/knowledge/AGENTS). `` In the turn's `[fushid]` header for a message, in the tool's result (`PostToolUse` context) for a call. At most once per service per session (`session_service_hints`, so a restart doesn't repeat it); never for `service_lookup`, `reply`, `post_to_group` or `session_note`; coding sessions none |
| Exact | a name of 3 or more characters, standing alone: no letter, digit or `_` on either side, and no `.` or `-` joining one (`acme.svc.orders` matches in `(acme.svc.orders)` and `acme.svc.orders.`, not in `acme.svc.orders_v2` or `x.acme.svc.orders`); case-sensitive |
| `service_lookup` | owner and group sessions, offered once an index has names; exact and prefix lookups (§2.5) |

**Groups.** The hint and `service_lookup` show names and paths only. Reading a doc follows its class: a pack doc read from a repo by its own class (and the owner's override), a repo's `knowledge` path only if the repo entry marks it `class: group-safe`. A group's hint names `knowledge_read` only for docs the chat may read and never suggests `code_read`; nothing here adds a code read to a group session (its code tools still read only the repos open to groups, `groupRead`).

---

## 3. Resolved defaults

| # | Point | Default | Reason |
|---|---|---|---|
| 1 | Knowledge, topics, memory | three separate stores (table at the top); the knowledge tools never return topic entries or memory, and `recall` never returns docs | owner decision, 2026-11-13 |
| 2 | Across personas | a pack is installed once per installation, and a persona reads it only if its config lists it; no implicit sharing | owner decision, 2026-11-13; per-collection subscriptions stay [Later] |
| 3 | Classes | `group-safe`, `restricted` with an `audience` of chat handles, `owner-only` (also when `class` is missing), filtered in fushid; a doc a session can't see reads as unknown | owner decision, 2026-11-13; a group can't learn that a doc exists |
| 4 | Restricted and outside members | never served in a chat with `allowExternalMembers: true` or an outside member present, even if listed | owner decision, 2026-11-13 |
| 5 | Posts after a privileged read | `post_to_group` needs the owner's card once an owner-only doc was read, or to a chat outside a read restricted doc's audience; the mark is per session, in the registry, inherited through the session card | owner decision, 2026-11-13; a paraphrase can't be matched, so the mark is on the session, not the text |
| 6 | What marks | a read of the doc and a search result showing its summary or lines; not the index | both show its content; the index lines are written for every reader |
| 7 | Which packs load | the persona config's `packs` list, default `[git, knowledge]` | nothing runs because a folder appeared |
| 8 | A bad pack | refused as a whole; fushid starts without it and tells the owner | §11 "a manifest that fails is refused as a whole"; losing a pack only removes capability, unlike a bad ACL |
| 9 | A bad doc | left out, the rest of the pack loads; a handle matching no chat is reported, the doc still loads | one missing date shouldn't drop a library |
| 10 | When packs load | at start only; doc text held in memory | what was reviewed is what runs; no half-copied pack |
| 11 | Search | words, every one must match, ranked by where they match, then by date | deterministic, testable, enough for hundreds of docs |
| 12 | Caps | search ≤ 10 results; read ≤ 400 lines, 64 KiB | in line with `code_read` |
| 13 | Citation | the tool output carries title, date and link; the skill and the tool descriptions ask for them; T17 grades it | a reply check can't tell a cited answer from an uncited one |
| 14 | Stale | the skill says so past 180 days | the date in the citation already shows age |
| 15 | Coding sessions | no knowledge tools | they work from the brief and the repo's own guidance |
| 16 | Changing the library | at the terminal only (the floor); a session may draft a doc in its scratch folder | §7 hard floor |
| 17 | Hash | recorded per pack at load; the pinned-hash check is M1 | a change shows in the audit log now |
| 18 | The thin skill | bundled in the generic `knowledge` pack; in-house packs carry docs and their query skills, not a second knowledge skill | §11 "one thin knowledge skill" |
| 19 | Alert shapes | in the pack's `policy.yaml`, applied only to alert sources' messages, first match wins; an unmatched alert is routed as today | real alert cards carry no short incident ID; the keys depend on the company's alerting, so they belong in its pack |

## 4. Gaps and open questions

| # | Found | Where | Resolution |
|---|---|---|---|
| G1 | The doc tag is called a "data class", which is also the manifest field with values `aggregate`, `user-level`, `code`, `docs`; and two classes don't cover an incident group's restricted docs | §9 table, §11 Knowledge | header `class` with three values and `audience` (§2.3); design change 1 |
| G2 | "Knowledge manifest tools": the runner runs an external argv, and the class filter has to be fushid's code | §11, T14 row | fushid's own tools (Q1) |
| G3 | No pack loader: `manifest = () => []`, `anchorPatterns: () => []`, and person-identifying patterns "from packs" have nothing to read | `compose.ts`, `config/schema.ts` | the loader (§2.2); policy per Q3 |
| G4 | The floor covers `~/.fushi/packs` only; the bundled `packs/` sits in the install folder, which owner sessions can write | `profiles.ts` `floorPaths` | add the install's `packs/` to the floor; the install's code itself goes to T16 (where the LaunchAgent runs it from) |
| G5 | A manifest tool named like a fushid tool is skipped without a word | `tools.ts` (`own.has(spec.name)`) | the loader refuses the pack (journey a, 3″) |
| G6 | How pack skills reach owner sessions: they load from the persona's `.claude/skills` only | `profiles.ts` (`settingSources: ["project"]`) | links into it (Q2) |
| G7 | §11 has the owner copy reviewed skills by hand into the persona's skills folder | §11 | the owner copies a reviewed pack into `~/.fushi/packs/` by hand; fushid links its skills (Q2); M1 sync replaces the copying |
| G8 | An owner session reading pack files directly (`Read`, `Grep`, `cat`) would bypass the marks, and would see edits the tools don't serve | §11 "owner sessions read the docs directly" | denied (Q6) |
| G9 | `daemon.status` doesn't say which packs loaded | protocol | additive `packs`, `packsRefused` (§2.2); shown by T15's `fushi status` |
| G10 | A group-safe or restricted doc can still hold user-level detail or a secret | §8 | the load-time check (§2.3); the reply checks still run on every group reply |
| G11 | No session reads an index file directly in a group (no file tools) | §11 "starting from an index" | the index through `knowledge_read {doc: "index"}`, filtered (§2.4) |
| G12 | ACL chat entries have no handle | `config/schema.ts` | optional `handle` (`^[a-z][a-z0-9-]{0,38}[a-z0-9]$`, unique across chats) on every chat entry; made on Allow, set with `/fushi name` (Q5) |
| G13 | `/fushi handle` already picks from the away list (`/fushi handle 1 3 5`) | owner commands §2.1 | `/fushi name <chat> <handle>` (Q5) |
| G14 | A marked session can pass what it read on without a post: a `remember`ed fact, a people note, a topic entry, a job's prompt | memory, people, T11, T13 | Q7: memory facts and people notes carry the writer's marks (built here); topic entries (T11) and jobs (T13) through the same `Marks.carry`/`Marks.inherit` calls when those tasks land |
| G15 | `post_to_group` today runs on "the owner's own instruction in this turn", which a marked session's post no longer gets by | `replychecks/path.ts` | §2.6: the rule first, then the instruction check for unmarked posts |
| G16 | Person names on alert cards (oncall, assignee) are colleagues' names, posted in the alarm group already | §8, reply checks | never repeated in any reply (Q8) |

Decisions:

- **Q1. Decided (owner, 2026-11-13):** the knowledge tools are fushid's own `knowledge_search` and `knowledge_read`: keyword search, title > headings and summary > body, case-insensitive, CJK text matched by substring; the class and audience filter is fushid's code.
- **Q2. Decided (owner, 2026-11-13):** fushid links each loaded pack's skill folders into the persona's `.claude/skills/` at start; it records its links and removes stale ones; a hand-copied skill with the same name wins. A live check confirms Claude Code follows the link.
- **Q3. Decided (owner, 2026-11-13):** the loader reads the pack's `policy.yaml`: `alert_sources`, `war_rooms`, `id_patterns`, `person_patterns` (§2.7). The keys feed routing anchors (T6) and the topic linker (T11) through a small typed API.
- **Q4. Decided (owner, 2026-11-13):** a doc without a `class` is owner-only and listed in the start notice.
- **Q5. Decided (owner, 2026-11-13):** chat handles are lowercase letters, digits and hyphens. One is made from the group's name when the owner allows it (the setup card or `/fushi allow`); when the name has no Latin letters, the setup card asks for a short name. `/fushi name <chat> <handle>` sets or renames it; `/fushi handle` stays the away list. Stored on the chat's entry in `acl.yaml` through the ACL writer (`src/core/config/write.ts`).
- **Q6. Decided (owner, 2026-11-13):** the knowledge folders are denied to every session: to Bash by the sandbox's read-deny paths, to `Read`, `Grep` and `Glob` by the guard's real-path rules. Only fushid reads them.
- **Q7. Decided (owner, 2026-11-13), to try:** marks travel with what a marked session writes (memory facts, people notes, topic entries, jobs), and a session that reads one is marked.
- **Q8. Decided (owner, 2026-11-13):** FUSHI never repeats a person field's value from an alert card (oncall, assignee) in any reply, anywhere; the reply checks use `person_fields`.

## 5. Build list (T14)

Each item names the clause of T14's row it meets.

- [x] Pack loader in `src/core/packs/load.ts`: persona config `packs` (default `[git, knowledge]`), bundled packs found from the package root, layout and name rules (§2.1), T8 schemas, refuse-as-a-whole, doc-level refusals and notes, audience check against the ACL, index check, hash, audit `packs.loaded`/`packs.refused`/`packs.skills`, the owner notice; wired in `compose.ts` (`installedPacks`) in place of `manifest = () => []` → *depends on T8 (the manifests load)*
- [x] Floor: the install's `packs/` in `floorPaths` (G4); every loaded pack's `knowledge/` in every session's `denyRead` (sandbox) and the guard's file scope; `Grep`/`Glob` refused inside a read-denied folder or over a folder that holds one (Q6)
- [x] Skills linked into the persona's `.claude/skills/` (`src/core/packs/skills.ts`; fushid's links are those pointing into a packs folder, stale ones removed, a hand-copied skill wins) (Q2) → *one thin knowledge skill*
- [x] `packs/knowledge/`: `pack.yaml` and the thin skill (§2.5) → *one thin knowledge skill*
- [x] ACL `handle` on chat entries (unique); made from the group's name on Allow (`handleFrom`, `-2` when taken), the resolved setup card asking for one when the name has no Latin letters; `/fushi name <chat> <handle>` in T18's parser and help; ACL writer `{op: name}` (Q5)
- [x] Library in `src/core/knowledge/` (`doc.ts`, `library.ts`): header parser and checks (three classes, `audience`, secrets refused, person patterns make a doc owner-only), the merged, filtered index → *index*
- [x] `knowledge_search` and `knowledge_read` (`access.ts`, `sessions/tools.ts`): profile, chat, handle and outside-member filter in fushid, unseen as unknown, caps, `docs` label, `tool.call` audit, local for the outside mark (Q1) → *group-safe search and read*
- [x] Tests (`test/knowledge.test.ts`, `test/packs.test.ts`, `test/knowledge-sessions.test.ts`, `test/packs-daemon.test.ts`): the fast-check property that a group session never gets an owner-only doc, or a restricted doc outside its audience or in a chat with outside members, from search, read or the index; a bad pack refused whole; clashes; symlinks; caps → *Group sessions see only docs tagged group-safe* (and restricted docs for their audience)
- [x] Marks (§2.6, `marks.ts`): `knowledge_reads` (migration 9), set by reads and search hits, inherited by a new session of the episode, the session card's line; the guard holds a marked `post_to_group` as a `risky_action` of the exact call; the post path refuses one the guard didn't release; tests for a paraphrase, a split post, a restricted read inside and outside its audience, a restart
- [x] Q7: memory facts and people notes a marked session writes carry its marks (`knowledge_carried`); `recall` and `person_info` of one mark the reader; `who_is` leaves such a note's role and team out of a group that may not see it; `KnowledgeAccess.carry`/`readCarried` ready for T11's topic entries and T13's jobs
- [x] Tool output carries title, `updated`, owner, class and the link; the descriptions and the skill ask for the citation → *answers cite document and date* (a T17 eval case to add with T17)
- [x] `daemon.status` `packs` and `packsRefused` (additive; `pnpm gen:protocol`) (G9)
- [x] Policy (`src/core/packs/policy.ts`, Q3): `policy.yaml` schema (§2.7); `policy.alertKeys`, `policy.warRoom`, `policy.idAnchors`, `policy.anchorSpecs`, `policy.personPatterns`; behind T11's `TopicPolicy` port (`packTopicPolicy`, `src/core/packs/topics.ts`), the one source of routing's and the Linker's anchors: `id_patterns` as `idAnchors`, the incident key with its window, the `ids` and the rule as `alertKeys` (an incident key must hold the rule or an `ids` key, T11's Q9); `person_patterns` into the reply checks; `person_fields` values (`AlertPersons`, a week, rebuilt from the registry at start) refused in every reply and post (Q8)
- [x] `CLAUDE.md` layout table: `src/core/packs/`, `packs/knowledge/`
- [ ] Owner, live: choose the in-house pack's skills, manifests, docs and alert shapes (tasks "Needs the owner", T8/T14); a first live load with it; check that Claude Code follows a linked skill folder (the skill shows up in an owner session); check that Claude Code applies the `Read(...)` deny rules to `Grep`/`Glob` over a parent folder; one real alert card of each shape and a shared war room through the core's reader and the policy

Built as written, with these choices made while building:

| Point | Built |
|---|---|
| Start notice | sent when an in-house pack is configured or anything was left out; the default `[git, knowledge]` with nothing wrong sends none |
| Search | plain words; a Latin word of 4+ letters also matches its stem (`retry` finds "retries") |
| A missing header field | named: "no `updated` in its header" |
| Registry | migration 9, after main's 6 (T13), 7 (`sticker_writes`) and 8 (T11); tested on a copy of the live registry (v8 → v9: rows kept, integrity and foreign keys clean) |
| T11 | the Linker and the router get `packs.topicPolicy`; `packs.access` (`carry`, `readCarried`, `carriedVisible`) is there for topic entries' marks (Q7) |

## 6. Design changes to apply

For the next docs pass on `docs/design/design.html`, `docs/m0/tasks.md` and the owner commands walkthrough (not edited here):

1. **§9 enforcement table, §11 Knowledge, §6 Credentials & isolation:** a doc's header carries `class: group-safe | restricted | owner-only` (missing means owner-only) and, for restricted, an `audience` of chat handles; restricted docs are never served where outside-company members are present. "Filtered by each doc's data class" becomes "by each doc's class and audience".
2. **§6 ACL administration details, §16, T18:** chat entries gain an optional `handle` (lowercase letters, digits, hyphens), made from the group's name on Allow, asked for on the setup card when the name has no Latin letters, and set with `/fushi name <chat> <handle>` (Q5).
3. **§7 Approvals, §8 Controls in M0, §9 table:** after a session reads an owner-only doc, every `post_to_group` from it needs the owner's approval card with the exact text; after a restricted doc, posts outside its audience do. The mark is per session, kept in the registry, and inherited through the session card.
4. **§11 Knowledge, §6, §9, T14 row:** "the knowledge manifest tools" becomes "fushid's knowledge tools (`knowledge_search`, `knowledge_read`)", with the runner's caps, label and audit (Q1); owner sessions read docs through them (Q6), not directly.
5. **§11:** add the pack layout (§2.1) and loading (§2.2): the persona config lists the packs; bundled packs come with fushid, others are reviewed copies in `~/.fushi/packs/`; a bad pack is refused as a whole and fushid starts without it; packs load at start only.
6. **§11 (packs), §4 Routing, §5 Topics:** a pack's `policy.yaml` declares ID patterns, person patterns and alert shapes (§2.7); routing and the topic linker use the incident keys, and the reply checks use the person fields.
7. **§1 Glossary (Knowledge, Memory, Topic), §11:** state the three stores side by side (owner decision): knowledge is curated docs, a topic log is a live log about one incident, memory is what the owner told FUSHI to keep; none feeds another on its own.
8. **§11 Across personas:** "one shared library per installation" becomes "packs are installed once per installation; each persona reads only the packs its config lists", so sharing is always explicit (owner decision); collections stay [Later].
9. **§11 Knowledge:** the one thin knowledge skill ships with the generic `knowledge` pack; an in-house pack carries docs, not its own knowledge skill. Group sessions read the index through `knowledge_read`, filtered to the lines they may see.
10. **§7 hard floor, §10:** the floor includes the install's bundled `packs/` folder, not only `~/.fushi/packs/`.
11. **§16 Console protocol:** `daemon.status` reports the loaded and refused packs.
12. **§8 Controls in M0:** a doc with a known secret is refused, and a group-safe or restricted one with a person-identifying pattern loads as owner-only.
13. **tasks.md T14 row:** Delivers "three doc classes with audiences; group-safe and restricted search and read as fushid tools; the pack loader with its policy; the privileged-read marks"; Acceptance adds "a doc a group may not see reads as unknown there; a marked session's group post needs the owner's card; a bad pack is refused as a whole and fushid starts without it".
