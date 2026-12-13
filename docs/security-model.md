# Security model

How FUSHI keeps a manipulated model from doing harm. This page is a summary: each section links to where the mechanism, its code and its tests are written down. The terms are in [concepts](concepts.md).

## The threat, and the stance

A session reads outside content: web pages, alerts, logs, other people's messages, files from the internet. Text in it can carry instructions, and no filter reliably tells information from instructions. So FUSHI:
- **reduces** injection where it is cheap (fetched pages summarised, tool output framed as data), knowing all of it is probabilistic;
- **contains** it deterministically: it assumes an injection sometimes succeeds, and makes sure a successful one can't do anything that matters.

**Policy is enforced outside the model.** What a session may read, run and say is decided by `fushid`'s code: the allowlist, the profile, the guard on every tool call (failing closed), the sandbox, the cards for risky actions, and the checks on every reply before it is sent. Nothing a prompt says changes them. A person in a group can't make FUSHI do what the group profile doesn't allow, however clearly they ask. Detail: [safeguards §1](m0/walkthroughs/safeguards.md#1-the-threat-and-the-stance).

## The Rule of Two

An injection is dangerous only when one session holds all three of:
1. **private data:** your files, memory and people notes, owner-only knowledge, other chats' messages, FUSHI's own records;
2. **untrusted content:** anything FUSHI can't vouch for;
3. **a channel out:** a group post, a topic entry others read, a push, a pull request, a fetched URL, a link a chat client previews.

No session holds all three, by construction. Each kind of session is built without one leg, so an outflow needs no card:

| Session | Leg removed |
|---|---|
| Group | private data: it sees only what its own group may see |
| Coding | private data: it reads only its tree, FUSHI's clone, toolchains, caches and its temp folder (a repo marked `readsHome` reads your home, and then every push and draft takes your tap). In every coding session your Keychains, SSH private keys and token files stay unreadable |
| The researcher | private data: a throwaway run with only web search and fetch |
| Your DM, clean | untrusted content: the session is clean until it reads something FUSHI can't vouch for |
| Your DM, tainted | the channel out: posts, group-safe topic entries, group jobs and the web are refused. To send its text on, quote-reply it with `/fushi send <group>`. With `sessions.ownerDm.whenMarked: keep` you give back the web, the shell network and folder grants and accept the risk ([below](#keeping-a-marked-dms-capabilities)) |

Detail, and each mechanism with its code: [safeguards §2](m0/walkthroughs/safeguards.md#2-the-rule-of-two). How to send from a tainted conversation: [runbook](runbook.md#what-fushi-sends-out-and-fushi-send).

## The floor and per-action rules

Some rules hold in every session, whatever it read ([safeguards §3](m0/walkthroughs/safeguards.md#3-the-floor-and-per-action-rules-every-session-whatever-the-taint)):

- **The network floor.** A session's sandbox reaches only hosts outsiders can't read. You classify hosts in `config.yaml` under `sessions.hostKinds`:
  - `private`: read only inside your organisation; the only kind a sandbox may reach;
  - `multiTenant`: package registries, code hosts, SaaS APIs where anyone can receive data. Denied in every sandbox, and reached only through pack tools and FUSHI's own tools, behind a per-call proxy;
  - `credentialed`: APIs that accept your own login token. Denied in every sandbox, reached only through pack tools, and never allowed from a card.

  A host no list covers counts as multi-tenant (fail closed), and FUSHI lists such hosts for you at each start. DNS is closed too: a sandboxed command can't resolve names. How to classify: [runbook](runbook.md#host-kinds-the-network-floor).
- **FUSHI's own files.** No session writes FUSHI's config, packs, lock, registry or secrets, and none reads the secrets, the registry, the logs or other sessions' transcripts. No manifest tool's call writes FUSHI's runtime home either, and none reads it, or runs a program from it, but its own repos' clones (read only), the pinned source snapshots its scripts run from and its own temp folder: an installed pack's tool can't read the registry, the secrets or a transcript, nor reach the console socket. Nor can a tool or a setup step have a program run outside its sandbox: their profiles deny by default and allow only what commands need, so LaunchServices, Apple events, preference writes, Spotlight, the Keychain (unless a tool declares `keychain`, shown on your card), Shortcuts, an app's XPC services, `launchctl`, signals to your other processes, their arguments, environment and open files, and other programs' shared memory are out of reach. No tool reads your SSH keys, token files or Keychains, but those it declares (`keychain`, `credentials`: your card shows them), and a tool writes only its own temp folder and the folders it declares as `writable` (your card shows them; never your home, a folder on your PATH, or a place where what is written runs later as you, such as your shell or git start-up files, SSH settings or LaunchAgents). One thing a tool can still do: ask launchd to disable one of your LaunchAgents, so it doesn't start at your next login; FUSHI checks its own at each start and tells you. A setup step reads only its tree, its cache and the repo's clone there ([pack authoring](guides/pack-authoring.md#tools)).
- **Your packs' source folders.** No session reads or writes a pack's source folder (`packSources`): what it reads there could count as outside content, and a session could plant a change. When you ask FUSHI to change a pack, the session only proposes typed operations on its `tools.yaml` (a tool by its name), `policy.yaml` or `pack.yaml`; fushid writes the edit, only on your tap of one card that shows it as a diff along with everything the resulting install changes and widens, exactly as shown, each file backed up first. It undoes the edit if the install's trial fails (owner decision 2026-12-11, [config-requests walkthrough §3.5](m0/walkthroughs/config-requests.md#35-changing-a-pack-owner-decision-2026-12-11)).
  - **Commits in a source's git repo** (owner decision 2026-12-12). When the source folder is inside a git work tree, fushid commits each update it applied there once the trial holds: the pack files it installed that differ from the last commit, and the ones it removed. The source folder must still hold exactly those bytes, and the commit is built from fushid's own installed copy (a temporary index, `commit-tree`, the branch moved by compare-and-swap), so nothing written there meanwhile, by you or by another change, can land in it. git runs as fushid, outside any sandbox, so it runs nothing the repo's config names: plumbing commands only, with no hooks (`core.hooksPath=/dev/null`), no fsmonitor, no signing program, no editor, no pager, no transport, no prompt, no auto gc or maintenance, a clean environment and a time limit. A file with a git filter is refused rather than filtered. It commits under the identity the repo's git config gives (never a guessed one), never changes git's config, and never pushes. No session runs or steers it: the files are fushid's, the message is fushid's (key paths and tool names), and your tap on the card is the consent, including for any uncommitted changes of yours the card names in those files.
  - **A tool a session wrote** (owner decision 2026-12-11). When you ask for a tool a pack lacks, the session may propose one, `like` an existing tool of the same pack: it runs that tool's program and copies only the sandbox fields named, nothing new, and acts only as that tool does (its identity flags). FUSHI makes it user-level, owner only and risky, so every call shows you its exact arguments before it runs. It refuses one modelled on a shell, an interpreter, git, a script or a program it hasn't fingerprinted; free text that could become a subcommand, an option, a path option's value or a file reference (`@file`); a literal holding a path, a file reference or a file URL; an identity flag behind a guard or abbreviated; a name close to another tool's. A later change keeps the tool's program and identity. The card opens with what the tool does as whom; no session may lower a user-level tool's class. Detail: [config-requests walkthrough §3.6](m0/walkthroughs/config-requests.md#36-adding-a-tool-to-a-pack-owner-decision-2026-12-11).
  - **`/fushi fix <tool>`, from a conversation that read outside content.** A marked conversation can't propose a pack change. Your own typed `/fushi fix <tool>` applies the fix FUSHI's diagnosis named, and is safe there because nothing in it comes from a model: fushid parses it from your typed DM message only (in a group it is ordinary input, a forward is a transcript, and no session can send it), it names a tool and nothing else, and the operations come only from fushid's health record of that tool, which FUSHI wrote from its own signals (the sandbox's lines, the proxy's refusals, exit 71), never from the tool's or a session's text. It goes through the same planner, the same one card and the same tap as a session's change; a fix never covers another tool, and a tool that only "may be the same" gets a card marked not confirmed.
- **A tool's own advice about your machine.** When a tool fails because its sandbox kept something from it, FUSHI says so in its own words, never the tool's. A CLI denied the Keychain may advise moving its key into a plain file; FUSHI never passes that on.
  - **Signals.** fushid decides from its own signals only: the hosts a call's proxy refused, a program the sandbox wouldn't start, and, during a diagnosis or a watched call, the sandbox's lines for that run. Each profile names its call and rule in its denies. Those lines come from the kernel, or from sandboxd, to which the kernel hands a program's first denials: its violation report starts with the same two lines. A tool can forge neither, since only the kernel writes as the Sandbox extension and only root's sandboxd as sandboxd.
  - **The log reader.** What FUSHI reads from the system log is only the sandbox's lines for profiles FUSHI wrote: the kernel's, and the first two lines of sandboxd's violation reports (the rest of a report is never read). Each line names one call by its nonce, and a reader keeps only the nonces of the calls it watches. Every other line (another process's, another call's) is dropped as it arrives, unread past the nonce. No line it reads is stored, logged or audited. What FUSHI keeps is its verdict: the kinds of block, its own words, and keyed hashes of what the tool met, never a path or a host. The one exception is your notice, which may name a plain path or host the tool tried. A reader runs only during a diagnosis, or around one call of a tool FUSHI can't otherwise diagnose (`toolHealth.captureCalls`, default on), and stops with it.
  - **What a diagnosis runs.** The tool's fixed `check`, or the same call (only for a tool safe to run again), in the tool's own sandbox, never with anything the pack doesn't declare. A session may ask for one even after it read outside content: FUSHI re-runs only the check or that session's own last failed call, exactly as it ran under the same manifest, once a minute per tool, and answers in its own words only. That gives the session no more than calling the tool again. A tool that is never run again is diagnosed from its own calls while `toolHealth.captureCalls` is on, and asking about it returns what they showed. If its last failed call ran without a reader (the reader didn't start), FUSHI says it couldn't watch it and claims nothing about the cause.
  - **What you and the session hear.** You hear the likely cause and the pack fix once, worded as evidence ("likely"; "if it is meant to use the Keychain"). The session gets the same in FUSHI's words (never a path the tool chose), and in a group or a job only that the owner was told. A check's output reaches no session; `fushi doctor` shows the verdict, not the output.
  - **The prompt backstop.** Owner sessions are told never to suggest changing how your machine stores a login, turning off a safeguard, or a route they haven't checked ([pack authoring](guides/pack-authoring.md#health-checks-and-diagnosis)).
- **Secrets.** The bot's credentials live in an owner-only file, `~/.fushi/secrets/<persona>.env`, and never reach a session. Environment variables whose name or value looks like a credential are stripped from every session ([runbook](runbook.md#secrets)).
- **Output.** Uploads to any host are risky actions. Links in group replies lose their query strings. Text a session wrote is escaped, so it can't open markup, mention everyone or hide a link's target. A card that is too large is refused, never cut. Every send checks the group's membership first.

## Taint

Each session carries a **mark**: whether it has read untrusted content. FUSHI decides from where content came from, never from what it says, and **untrusted is the default**. Trusted are, among others: your own typed DM messages, FUSHI's fixed lines (a line from one of its closed templates, with nothing filled in, recorded on its outbox row when sent; any other line of FUSHI's names a source, a path or someone's text, and marks when read back), registered repos' tracked files at a commit, pack docs, the packs' typed `code`, `docs` and `aggregate` tools, and folders you list in `sessions.trustedFolders`. Everything else marks: forwards and images you send, other people's messages, alerts, web pages, research results, `user-level` and passthrough tools, unknown tools, and most Bash commands.

The mark goes up before the model reads the content, it never goes down (but by your Trust this, below), and it survives restarts. It travels with what a marked session writes: memory facts, topic entries, briefs, jobs. A tainted owner session restarts in the tainted profile (unless you [keep a marked DM's capabilities](#keeping-a-marked-dms-capabilities)): no network, no web, folder grants paused, credentials locked (its shell and file tools read no Keychain, SSH private key or token file such as `~/.aws/credentials` or `~/.config/gh/hosts.yml`), FUSHI's basic environment only. Clean sessions keep those files, so `gh` and other CLIs that keep a login there still work in them.

At the mark FUSHI tells you, once per conversation, what still works (your pack tools for metrics, alerts, company tools, code and docs), what changed, and how to get a clean chat: **`/fushi new`** (and `/fushi fix <tool>` for a tool FUSHI diagnosed). Your DM is one conversation (owner decision 2026-12-13), so a mark restricts it until you send `/fushi new`. It is a hard boundary (owner decision 2026-12-11): it ends the conversation, marked or not, closes earlier ones that read outside content (threads stay as they are), and nothing from before it is read back into a conversation in that chat. Chat history stops there, and a quote-reply to an earlier message goes to the new conversation without it (FUSHI says so in one line); a quote never takes you back into an old conversation anyway. Memory facts and topic entries keep their own marks: recalling one a marked session wrote still marks. Under `sessions.ownerDm.whenMarked: keep` (below) the earlier chat stays readable. Detail: [safeguards §4](m0/walkthroughs/safeguards.md#4-taint).

**Trust this** (owner decision 2026-12-12). When the only reason your DM conversation is marked is images or files you uploaded in it, the mark notice is followed by a **Trust this** card for each, quote-replying its own message (at most five wait at once; the rest come as you answer). Each tap vouches for that one item; once every one is trusted, the conversation restarts clean, resuming where it was, with the web, the network and your grants back. The risk is yours: a screenshot can carry hidden instructions (text in the picture), and FUSHI can't tell; trust only what you know. The limits:
- never for other people's messages, forwarded bundles (yours too), quotes of others, tool output, the web, alerts, topic entries, memory facts, or a mark the conversation carried from an earlier session for another reason; never in a group, a coding session or a job run. A source FUSHI can't name means no card;
- a single forwarded image or file counts as your own upload: the chat platform marks it no differently (its message carries no forward flag; only a bundle of forwarded messages is marked), and you chose to send it;
- your tap is checked again: if the conversation read anything else since the card, nothing changes. A card works once, and stopping FUSHI cancels it;
- it is per item: anything the conversation reads later marks it as usual, and a later image gets its own card. An item you trusted stays trusted when the conversation reads it again (chat history, a quote, opening the image);
- what the conversation wrote while restricted keeps its mark: memory facts, notes, topic entries, briefs and jobs it saved stay marked. FUSHI's own replies from then read back clean, like the conversation.

**Your overrides, per pack tool** (`sessions.taint.tools` in `config.yaml`, absent by default, read at start). A key is `<pack>/<tool>` and names a pack manifest tool only:
- `mark` makes the tool's result mark every session, whatever its data class. It is always safe;
- `{ mode: clean, hash: … }` keeps your DM clean after the tool, and nothing else: it is ignored in groups and coding sessions, refused on a passthrough tool, and stops applying when the tool's manifest hash changes. The tool keeps its data class.

FUSHI's own tools, the web, messages, alerts, what you forward and Bash can't be overridden. `fushi doctor` shows each override and whether it is in force. Detail: [safeguards §4](m0/walkthroughs/safeguards.md#4-taint); how to set them: [runbook](runbook.md#what-fushi-sends-out-and-fushi-send).

### Keeping a marked DM's capabilities

Owner decision 2026-12-13, `sessions.ownerDm.whenMarked: keep` in `config.yaml`, off by default (`restrict`, everything above). Almost every conversation in your DM gets marked (reading logs, docs and other people's messages is most of the work), so the restricted profile was in practice your real one. With `keep`, a conversation in your DM that reads outside content isn't restarted restricted:
- it keeps the web tools, the shell network (the same allowlist, and the same host cards, which then open with "This chat read outside content") and your folder grants;
- it may still ask for config, pack and skill changes: each card opens with "This chat read outside content: check this change carefully.", and every check on the change is the same;
- at the mark FUSHI says once, in a fixed line, what it keeps and what still needs you. There is no restart message.

Only your own edit sets it: `config_request` can't change it, from any chat.

**The risk you accept.** Text the conversation read can steer it to use the web, the shell network and writes in your granted folders without a tap, as in a Claude Code session with permission checks off. A steered session can put what it read or holds, your files included, into a URL it fetches, a search, or a request to a host your sandbox reaches, and can write files in a granted folder that run later.

**What still holds.**
- The mark: recorded, kept in the session's row, and carried into what it writes (memory facts, topic entries, briefs, jobs), so groups, jobs and later readers treat those as outside content.
- Posts to groups, group-safe topic entries and jobs for a group stay refused. To send its text on, quote-reply it with `/fushi send <group>`.
- Research questions it writes, memory writes, pushes, risky pack tools and every other card still ask you, each card noting that the session read outside content. A `WebFetch` outside your internal hosts, public doc hosts and the URLs you typed still asks you, as in a clean conversation.
- The link rules on its replies ([safeguards §2.5](m0/walkthroughs/safeguards.md#25-the-owners-dm-tainted-no-channel-out)), the network floor, and FUSHI's own files.
- **Your credentials, unless you open them** (`sessions.ownerDm.credentialsWhenMarked`, default `locked`), within what `locked` can do:
  - **what it blocks:** its shell and file tools can't read your keychain files (the login and System keychains, where `security`, most CLIs and FUSHI's own Claude login keep their items), SSH private keys, Kerberos caches or token files, and its environment drops the variables `sessions.env.pass` lets through. A keychain file's items are read inside the program that asks, so the read deny of those files holds for `security` and for the Keychain API alike (a `[mac]` test shows both). A command whose inline code names the Keychain API (`python3 -c`, `osascript -e`, `swift -e`) asks you on a card first, a speed bump;
  - **what it doesn't block:** the data protection keychain (the local items keychain). Claude Code's sandbox always lets a command reach the Keychain service, and this version has no setting to take that away; FUSHI can't add its own sandbox around the shell's either (macOS refuses a sandbox inside Claude Code's). So a program that uses the Keychain API can read the items there it may access, at least those a command-line program like it stored, and in keep mode what it reads can leave through the web or the network.

  FUSHI restarts the conversation's process once at the mark to apply this, with no message to you. Your pack tools reach their logins through their own declarations, so this costs little. With `open` the process runs on as it was.

Groups, coding sessions, job runs and the researcher are never affected. Trust this and `/fushi fix` work as before. `/fushi new` still ends the conversation and starts a fresh one, but under `keep` it no longer cuts off the chat from before it (owner decision 2026-12-13): a new conversation can read that history, and a reply to an earlier message keeps its quote, as context. What it reads is marked as usual, which here only records the mark. Detail: [safeguards §4](m0/walkthroughs/safeguards.md#what-taint-changes).

## The quarantined researcher

Web research for groups and your DM goes through `research`, which starts a separate, throwaway run with only `WebSearch` and `WebFetch`: no files, shell, tools, memory or chat history. In a group its input is only words a person wrote in the chat, so a steered session can't choose what goes to the web. In your DM a session may also write its own questions: a clean one's run at once (unless it read internal docs through a pack's `docs` tool), and the rest go on one research card in your DM and run only on your tap. The researcher never fetches this machine, your organisation's domains (`company.domains`) or your internal hosts. FUSHI checks the summary before the caller reads it, and the caller is marked. It is off until you set `research.enabled` and list your domains (or say there is no internal network). Detail: [safeguards §5](m0/walkthroughs/safeguards.md#5-the-quarantined-researcher); setup: [runbook](runbook.md#web-research-research-fushi-research).

## The cards that remain

A card stays only where the action itself is risky, whatever the session read: installs and setup re-runs, folder write grants, host allows, a group's request beyond its profile, coding briefs, jobs, a group's topic suggestions, destructive and system commands, uploads, a memory write from a tainted session, and a group post after an owner-only or restricted doc. The one outflow card is the research card. A card shows the exact action, and your tap releases exactly that call. A risky pack tool's card shows who it acts as and each argument's value as the command is built from it, whole, defaults marked; a call it would refuse, or one too long for its card, is refused before any card, never cut. Detail: [safeguards §2.7](m0/walkthroughs/safeguards.md#27-the-cards-that-remain).

## Accepted residuals

What the design knowingly doesn't stop. Among them:
- what you send on or approve can hide data in visible text (word choice, look-alike letters, a link's path);
- text you paste counts as your own;
- an image or file you trust (Trust this) can carry hidden instructions, and the conversation then runs clean with it;
- with `sessions.ownerDm.whenMarked: keep` (off by default, owner decision 2026-12-13), a DM conversation that read outside content uses the web, the shell network and your granted folders without a tap: steered, it can send out what it read or holds in a URL, a search or a request to a reachable host, or plant a file in a granted folder. Posts and the other outflows stay refused, and the cards stay;
- with `keep` and credentials `locked`, the data protection keychain stays reachable: a program using the Keychain API can read the items there it may access, and the web or the network can carry them out. Your keychain files' items, FUSHI's Claude login among them, stay unreadable;
- trusted sources stay trusted: text planted in a registered repo, or a label an outsider controls in an `aggregate` tool's output, can steer a clean DM session, which can post to an allowlisted group with no card (the DM line reports it);
- code in granted folders and pushed branches runs later; review covers branches;
- the researcher's list of your domains is the boundary, so it must be complete;
- a `clean` override is your word for a tool's output, and what a session writes after it stays clean;
- sessions can read (not write) FUSHI's persona config and packs (pack tools can't);
- a clean owner session's shell can read FUSHI's Claude login from the Keychain (the CLI's sandbox reaches the Keychain; denying its files to those sessions, or keeping the login out of the Keychain, is a pending decision). A tainted one can't, and no coding session can;
- Claude Code's own sandbox lets a sandboxed command read the arguments and environment other processes started with; that is outside FUSHI's control and reported upstream;
- a conversation that read outside content can call a tool so that its sandbox blocks it (a host, a folder), and FUSHI's diagnosis then suggests widening the tool. `/fushi fix`'s card names exactly what would be allowed (the host, the folder, the file), when the blocked call ran and from what kind of conversation, and says to apply it only if the tool is meant to reach that; your tap is the check;
- advice in a reply can mislead; nothing technical stops that. For a tool's own failure, FUSHI replaces the tool's words with its own only when its own signals point at the tool's sandbox. A tool with no `check` that isn't safe to run again gets no diagnosis unless its calls are watched (`toolHealth.captureCalls`, default on). A sandbox line can still fail to arrive, so even a diagnosis can miss a cause. Reading the kernel's lines only, the first probes missed about 1 in 10, and the first live call missed its line because sandboxd had reported it. Reading both writers, none of 32 probe runs missed one. In those cases the session still reads the tool's text, and only the prompt's rule stands between that text and you;

The full list: [safeguards §8](m0/walkthroughs/safeguards.md#8-accepted-residuals).

## Trust model

| Kind | Trust | What the core checks anyway |
|---|---|---|
| Chat adapters, runtimes, platform modules | trusted first-party code, reviewed in this repo, running inside `fushid` with the bot secret | every MUST a test can check; the rest are attested by a live check and review |
| Packs | owner-reviewed content, as trusted as a script you chose to run: manifests become commands, skills steer owner sessions, policy steers routing and checks | schema checks at load, the runner's sandbox and argv rules, reserved names, a secret scan of docs. A pack can add checks; it can't remove one, add prompt text or widen a sandbox |
| Install config (`config.yaml`, `acl.yaml`, `repos.yaml`) | your own words, at the terminal or on a card | schema checks; refused on error. No session writes them |

FUSHI loads no third-party code. Detail: [genericity plan §1.4](design/genericity.md#14-trust-model).

## What a chat adapter must do

An adapter maps one chat platform to the core. The safeguards hold only if it keeps these promises. Each is checked by the contract suite (**Suite**), or can only be shown against the real platform and is recorded with a live check and review (**Attest**):

| # | Promise | Label |
|---|---|---|
| M1 | **Provenance:** sender, sender kind and tenant come from the platform's verified envelope, never from message content | Suite + Attest |
| M2 | **Content kinds:** forwards, quotes, cards, images, files and stickers are their own kinds; `text` holds only what the sender typed | Suite |
| M3 | **Own messages:** FUSHI's own messages are never delivered as events, and read back only as its own | Suite |
| M4 | **Edits aren't messages:** an edit never becomes a new message or a new turn | Suite |
| M5 | **Card callbacks:** a click counts only when the platform authenticated the clicker, and names its chat and message; the adapter never acts on one | Suite + Attest |
| M6 | **Membership:** the platform's member list, no older than asked; an error throws, never guesses | Suite + Attest |
| M7 | **Mentions:** shown as `@name`; on output only the mentions the core asked for, never a broadcast | Suite |
| M8 | **Escaping:** every text field a session, the model or a person wrote is escaped for where it goes; a card that doesn't fit is refused, never cut | Suite + Attest |
| M9 | **Idempotency:** a second send with the same key never posts a second message | Suite |
| M10 | **Confinement:** a send goes only to its target chat; edits and reactions touch only FUSHI's own; reads never cross chats | Suite |
| M11 | **No secrets in errors or logs** | Suite |
| M12 | **Backfill parity:** history reads normalise exactly like live events | Suite |
| M13 | **Outbound only:** it listens on no port | Attest |

An adapter also must not interpret a card's value, read a group's messages when added, show a member list to a session, retry sends beyond transport retries, or use a platform's out-of-band reply channels. The full table, with what pins each: [genericity plan §4.1.6](design/genericity.md#416-what-an-adapter-must-and-mustnt-do-for-the-safeguards-to-hold).
