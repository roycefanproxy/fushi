# Owner sessions' write scope, folder grants and the install action

Status: **built offline (2026-11-18)**, per the owner's approved design of 2026-11-18. Not live-checked yet (see §6).

Code: `src/core/sessions/writescope.ts` (the never-writable places, the folder a card offers, the grants FUSHI won't offer), `src/core/sessions/profiles.ts` (the owner's `allowWrite`), `src/core/risk/classify.ts` (`writes`, creation counts as overwrite, grants as workspace), `src/core/sessions/guard.ts` (the never-writable refusal, the grant hold), `src/core/grants/` (the cards, the registry rows, `/fushi grants`), `src/core/registry/grants.ts` and migration 20, `src/runtimes/claude/session.ts` (`setWriteGrants`), `src/core/sessions/install.ts` and `manager-requests.ts` (`workspace_request`), `src/core/approvals/desk.ts` (the install card). Tests: `test/write-grants.test.ts`.

## 1. Why

An owner DM session reads outside content: web pages, docs, alerts, forwarded messages. Prompt injection in that content could make it plant code that runs later as the owner (a LaunchAgent, a line in `~/.zshrc`, a git hook). Before this change an owner session could write anywhere in `$HOME`, and creating a new file outside its workspace (`touch`, `mkdir`) raised no card. Now writes are scoped; reads and running commands stay as they were.

## 2. The default write scope

| Profile | `allowWrite` |
|---|---|
| owner | its scratch folder (`sessions/<id>/tmp`), its own shell `$TMPDIR` (`shell-tmp/<id>`), then the folders the owner granted it. **Not the home folder**, and since safeguards §3 (2026-11-19) not `/tmp` or the process's `$TMPDIR` (the owner's user temp folder) either: a session's only temp folder is its own. On macOS a bare `mktemp` ignores `$TMPDIR` and fails there; `mktemp "$TMPDIR/x.XXXXXX"` and `mktemp -p "$TMPDIR"` work, and the session's rules say so |
| coding | unchanged: its tree (and `.git` on the checkout layout), scratch, shell `$TMPDIR`, repo memory, the repo's `writable` paths |
| group | unchanged: nothing |

These are what the code already called the session's own places: the risk check's workspace (`scratch`, `tmpdir`, `worktree`) and the profile's "own" list kept out of the runtime-home floor. The shell temp **root** is not on the list, only the session's own folder under it: the root holds every other session's folder too.

## 3. Folder grants

A write outside the scope asks the owner. "A write" is a `Write`, `Edit` or `NotebookEdit` target, or any path the risk check sees a Bash command write (redirects, `cp`/`mv`/`rm`/`tee`/`touch`/`mkdir`/`sed -i`, …: the classifier's new `writes` list). The guard holds the call (the turn shows `waiting_approval`) and fushid sends a card to the owner's DM:

> **Let this session write in `~/notes`?** Session s12 wants to write `~/notes/todo.md` (from `Write file`). · **[This folder, this session]** **[Always for this folder]** **[No]**

| Tap | Effect |
|---|---|
| This folder, this session | a `write_grants` row, scope `session`: this session only, until it ends |
| Always for this folder | a `write_grants` row, scope `always`: every owner session, until revoked |
| No | the call is refused; the session isn't asked about that folder again |

- **The folder offered:** the target itself when it is a folder or the call makes one (`mkdir`), else the folder it is written in.
- **What a grant covers:** the folder and everything under it. It is added to the sandbox's `allowWrite`, the guard's file scope and the risk check's workspace, so later writes there need no card and aren't risky. The `.git` folders and files inside it (a bounded walk: 4 levels, 2,000 folders, no symlinks, `node_modules` skipped) are added to `denyWrite`.
- **Live, not a restart:** the CLI applies a `sandbox` sent with `query.applyFlagSettings` to its next command, also while the call waits in the guard's hook. A probe on Agent SDK 0.3.318 showed it, and the `[mac]` test pins it with the real CLI and sandbox: a command outside the scope is refused, the next one after the grant runs, and the one after the revoke is refused again. So the held call itself runs once granted. If the runtime can't apply it (an older CLI), the held Bash call is told to run again on the next turn, and the process restarts after the turn with the new list (resume keeps the conversation). A held `Write` or `Edit` goes on either way: file tools aren't sandboxed, and the guard holds them to its own scope.
- **Never without a tap:** grants are made only by `WriteGrants.decide`, from a card click (the intake checks the owner and the single-use `grant` token). No session tool makes one. The registry is on every session's floor, so no session can edit the store.
- **Anti-spam:** one card waits per session at a time; a second ask for the same folder joins the waiting one; a folder the owner said No to isn't asked again in that session; one call may ask for 3 folders at most.
- **Grants FUSHI won't offer** (refused at once, no card): outside the home folder; the home folder itself; FUSHI's runtime home or a folder holding it; a never-writable place, a folder inside one, or a folder holding one (`~/Library` holds `~/Library/LaunchAgents`). A folder is checked by the path given and by its real path, at the card, at the tap and each time the grants are read.
- **Listing and revoking:** `/fushi grants` lists the always grants and the session grants of open sessions; `/fushi grants revoke <n>` takes one back. Running sessions lose it at once (the same live path, or a restart after the turn).

## 4. Never writable, for any session

Denied in every profile's sandbox (a deny wins over a grant's allow) and in the file tools' `Edit(...)` deny rules (the guard holds the file tools to the same lists as they change). A write the guard sees there is refused outright, with no card: the reply tells the session to show the owner the exact change to apply by hand.

| Place | Why |
|---|---|
| `~/Library/LaunchAgents` | launchd starts what's there as you |
| `~/.zshrc`, `.zprofile`, `.zshenv`, `.zlogin`, `.zlogout`, `.bashrc`, `.bash_profile`, `.bash_login`, `.bash_logout`, `.profile`, `~/.config/fish` | shell start-up and login files run in every new shell |
| `~/.ssh` | ssh runs its `rc` and `config` commands (`ProxyCommand`, `LocalCommand`) as you |
| `~/.gitconfig`, `~/.config/git` | global git settings: hooks path, aliases, filters, credential helpers |
| any `.git` folder (in a coding session, its own tree's is its sandbox lists' call) | hooks and config run on the next git command |
| `~/.claude`, `~/.claude.json` | **added:** Claude Code's settings hooks and MCP servers are commands it runs as you; its skills and CLAUDE.md instruct every session you start (the brief's "Claude settings") |
| `~/.local/bin` | **added:** FUSHI installs its `fushi` command there, so it is on your PATH: a program written there runs when its name is typed |
| FUSHI's own config, secrets, registry (the floor), `~/.local/bin/fushi` | unchanged |

Checked and not added: `~/Library/LaunchDaemons` is not a launchd location (launchd reads daemons only from `/Library` and `/System/Library`, which are root's and outside every session's scope anyway); Linux autostart folders (FUSHI runs on macOS); editor and tool rc files (`~/.vimrc`, `~/.npmrc`): they run only when that tool is used, which isn't as clear.

**Added 2026-11-19 (safeguards §3):**
- **files that name a command to run:** `~/.aws`, `~/.kube`, `~/.config/gcloud`, `~/.azure`, `~/.docker`, `~/.config/containers`;
- **package-manager rc files:** `~/.npmrc`, `~/.yarnrc`, `~/.yarnrc.yml`, `~/.bunfig.toml`, `~/.config/pnpm`, `~/Library/Preferences/pnpm`, `~/.pypirc`, `~/.pip`, `~/.config/pip`, `~/.condarc`, `~/.gemrc`, `~/.cargo/config(.toml)`;
- **CLI auth and helper configs:** `~/.config/gh`, `~/.netrc`, `~/.git-credentials`, `~/.terraformrc`, `~/.config/direnv`, `~/.direnvrc`;
- **shell and editor configs:** shell framework folders (`~/.oh-my-zsh`, `~/.zprezto`, `~/.zim`, `~/.zsh`, `~/.config/zsh`, `~/.bash_it`), `~/.inputrc`, `~/.config/starship.toml`, vim and neovim (`~/.vimrc`, `~/.gvimrc`, `~/.exrc`, `~/.vim`, `~/.config/nvim`), tmux (`~/.tmux.conf`, `~/.config/tmux`), the editor (`~/.vscode`, its and Cursor's `Library/Application Support/*/User`), macOS Services (`~/Library/Services`);
- **folders on the PATH:** `~/bin`, `~/go/bin`, `~/.cargo/bin`.

A folder holding one of these is never offered as a grant (`~/go`, for example, holds `~/go/bin`).

**`outside-run` in a granted folder:** a write the risk check sees to one of the following is held for a `risky_action` card with the exact command or content, though the folder is granted:
- `.claude/`, `.mcp.json`, `CLAUDE.md`, `AGENTS.md`;
- `.envrc`, `.vscode/tasks.json`;
- `.husky/`, `.githooks/`, `.pre-commit-config.yaml`, `conftest.py`;
- `setup.py`, `build.rs`, Makefiles (`Makefile`, `makefile`, `GNUmakefile`, `*.mk`), `package.json`;
- `.github/workflows/`.

A write hidden inside a script isn't seen; that is §8's residual for code in granted folders. `setsid`, `nohup` and `disown` are `outside-run` in every session.

An owner session's write to a path the check can't resolve was already a card (§5). A clone-layout coding session gets no path rows, so there its sandbox's `denyWrite`, which holds this whole list, is the check.

The CLI also refuses some of these inside an allowed folder on its own (`.git/hooks`, `.git/config`, shell rc files); FUSHI doesn't rely on that.

## 5. Creation counts as overwrite

The risk check's `files` row now covers creating: `touch` and `mkdir` outside the workspace are risky like `>` or `cp` (they weren't), and so is one on a path FUSHI can't resolve. In an owner session they ask for a grant like any other write.

## 6. The install action

`workspace_request {action: "install", command, path?}` (owner sessions only, not in job runs). The other actions (clone, convert, import, remove, close, rename) are in [workspace.md](workspace.md).

1. **The owner's own words:** the guard refuses the call before any card unless the turn's last message is the owner's own, in the DM (not an alert, a schedule or someone else's text), as `job_draft` does. Injected content can't make cards.
2. **The allowlist:** `brew install|reinstall|upgrade|uninstall [--quiet|-q|--verbose|-v] <formula…>`, parsed without a shell. Every other word must be a formula name (lowercase, digits, `+ - _ .`, an optional `@version`; at most 10). No taps (`user/repo/name`), URLs, paths, casks, other flags, quotes or shell syntax. `--formula` is added to `install`, `reinstall` and `upgrade`, so a name can't resolve to a cask (an app that may run its own installer). Anything else is refused before any card.
3. **The card:** "Run `brew install --formula jq` on your Mac? (outside the sandbox)" with **[Run] [No]**: a `risky_action` approval bound to the exact input, as every held call.
4. **The run:** on the tap fushid runs exactly that argv (Homebrew's absolute path, a basic environment with FUSHI's secrets blocked, auto-update and hints off), outside the session's sandbox, with a 15-minute limit. Each output line goes to the session's progress card as it comes, the output (capped) is the tool's result, and the audit records the argv, exit code, duration and the output's tail (`workspace.install`). One tap runs it once.
5. **npm and pnpm** (safeguards §7 step 2, owner decision 4: the network floor takes the package registry out of the sandbox). `pnpm add -g` and `npm install -g` with package names only (`name`, `@scope/name`, `name@1.2.3`: no URLs, git specs, paths, tarballs or flags but `--silent`, `--no-fund`, `--no-audit`); the card says the packages' install scripts run. `pnpm install --frozen-lockfile` and `npm ci` with `path`, a folder granted to the session, run there with `--ignore-scripts` (pnpm also `--ignore-pnpmfile`); the card names the folder and its lockfile. A project install is refused with no lockfile, with a `.pnpmfile.cjs`, or when the folder's `.npmrc` or `pnpm-workspace.yaml` sets a registry, a scripts or code setting, a place to write or the network path differently from the owner's `~/.npmrc`. npm and pnpm run from the owner's PATH, with PNPM_HOME, and never switch to another package manager version.
6. **Everything else** stays an ordinary sandboxed command, and `brew` in a session's Bash stays risky (the `system` row), as before.

## 7. Live checks (owner, on the Mac)

- [ ] An owner session asked to save a note in `~/notes` shows the grant card; **This folder, this session** lets the same call finish and a later `echo >> ~/notes/x` run with no card.
- [ ] **Always for this folder**, then `/fushi grants` lists it, a new DM session writes there without a card, `/fushi grants revoke 1` closes it again.
- [ ] Asked to add a line to `~/.zshrc`, the session replies with the change for you to apply.
- [ ] "install jq" in the DM shows the Run card; Run installs it and the session reports brew's output.
