# Quickstart

From nothing to FUSHI's first reply in your Lark DM, on your Mac. Most of the time goes on the Lark app; `fushi init` does the rest and asks before it writes anything. Allow about 15 minutes.

You end up with:
- `fushid`, FUSHI's background service, running as your LaunchAgent;
- the `fushi` command, your terminal for it;
- `~/.fushi/`, FUSHI's home: its config, its secrets file (owner-only), its registry and its own Claude Code login.

## 1. What you need

- **A Mac** (macOS): the LaunchAgent and the Seatbelt sandbox FUSHI runs its tools in are macOS's.
- **Node 26.11 or a later 26** ([`.node-version`](../.node-version)), **pnpm** (the version in `package.json`'s `packageManager`) and **git** (`xcode-select --install`).
- **Claude Code** (`claude` on your `PATH`) and a Claude account to log it in with.
- **A Lark app** for the bot: you need the right to create a custom app in your organisation's Lark developer console, and to publish it (or someone who can approve it).
- About 5 GiB free disk. Optional: `ffmpeg` (animated stickers from others) and `resvg` (sending SVG images), both from Homebrew.

## 2. Get a release

FUSHI installs from release tags (`vX.Y.Z`), never from a branch. Clone FUSHI's repo, check out the newest tag and install its dependencies:

```sh
git clone <FUSHI's repo URL> fushi && cd fushi
git checkout "$(git tag --list 'v*' --sort=-v:refname | head -1)"
pnpm install --frozen-lockfile
```

## 3. Log FUSHI's Claude Code in

FUSHI runs Claude Code with a config folder of its own, kept apart from yours. Log in there once:

```sh
CLAUDE_CONFIG_DIR=~/.fushi/claude claude
```

Then type `/login` and follow it. Quit Claude Code when it says you're logged in.

## 4. Make the Lark app

In the Lark developer console (`fushi init` prints these same steps when it gets there):
1. Create a custom app for your organisation, one per persona.
2. Turn on its **bot** capability.
3. Under events and callbacks, choose the **long connection** (no public URL needed), and add the events `init` lists: messages received and read, reactions, the bot and people joining or leaving groups, the bot's DM being opened, the bot menu, and card actions.
4. Add the permissions those events and sending messages as the bot need (the console suggests them), plus `im:resource` (to send you images) and, optionally, `contact:user.base:readonly` (people's names in replies and cards).
5. Publish a version of the app and have it approved, so the bot can be found and messaged.
6. Copy the **app ID** (`cli_` and 16 hex digits) and the **app secret** from its credentials page.

## 5. Run `fushi init`

From the release checkout:

```sh
node src/cli/main.ts init
```

It goes through nine steps; Enter takes the default in brackets.
1. **This machine:** Node, macOS, a sandbox that really runs, git (a FAIL stops it before anything is written); pnpm, Claude Code and its login, ffmpeg, resvg and disk space are warnings.
2. **Home and persona:** `~/.fushi` (`FUSHI_HOME` moves it) and the persona, `fushi`. On a second run it offers to keep each file it finds.
3. **The chat app:** the steps above, then the app ID and the app secret (typed hidden). It checks them with one read-only call, the bot's own info, and stores them in `~/.fushi/secrets/fushi.env` (owner-only).
4. **You, the owner:** it connects as the bot and prints a code such as `fushi-042137`. Send that code to the bot in a direct message: the sender Lark verifies becomes the owner. (Or type your ID and tenant, as `lark:<id>`.)
5. **Chats:** nothing to do. Your DM needs no entry; groups come later, from a setup card.
6. **Repos:** optional. Repos FUSHI may read, read only and owner-only. You can also ask FUSHI to clone one later.
7. **Packs:** the bundled `git` and `knowledge` by default.
8. **The files:** it shows `config.yaml` and `acl.yaml` (and `repos.yaml` if you added a repo), asks, writes them and checks them as fushid will.
9. **Install:** no release is deployed yet, so it says so and stops here. That's expected.

`fushi init` can be run again at any time: the same answers change nothing. To redo one step: `node src/cli/main.ts init --step owner`. Unattended setups and every option are in the [runbook](runbook.md#setup-first-install).

## 6. Deploy the release, then install

From the same checkout, deploy the tag you checked out:

```sh
tools/deploy-live.sh "$(git describe --tags --exact-match)"
```

It downloads that release from GitHub into `~/.fushi/app/`, installs its dependencies, checks the config `init` wrote, and points `~/.fushi/app/current` at it. If FUSHI's repo is private, give it a read-only token for this run: `FUSHI_GITHUB_TOKEN=<token> tools/deploy-live.sh …`.

Then install the LaunchAgent and the `fushi` command, from the deployed release:

```sh
node ~/.fushi/app/current/src/cli/main.ts init --step install
```

It shows the LaunchAgent's plist, asks, loads it and writes `~/.local/bin/fushi`. If `~/.local/bin` isn't on your `PATH`, it prints the line to add for your shell. fushid is now running.

## 7. Say hello

In Lark, open your DM with the bot and send it a message: "hi, what can you do?" FUSHI reacts to show it has your message, then replies. At its first start it may also DM you a few notices, such as the packs it loaded; that's expected.

No reply? Check the next step.

## 8. Check it

```sh
fushi doctor
fushi status
```

`fushi doctor` checks the secrets file and socket permissions, the LaunchAgent and its last exit, then whether fushid answers and its state. It works while fushid is down. `fushi status` shows fushid's adapters, sessions, what waits for you and the packs. The logs are in `~/.fushi/logs/`.

If FUSHI's repo is private, store a read-only token for upgrades from chat: `fushi secret set FUSHI_GITHUB_TOKEN` (a fine-grained token with only that repo and Contents: read-only).

## Next

- **A group:** add the bot to a group. FUSHI sends you a setup card in your DM; allowing the group there adds it to `acl.yaml`.
- **Your hosts:** tell FUSHI which of your organisation's hosts sessions may reach, and classify each one: [host kinds](runbook.md#host-kinds-the-network-floor).
- **A pack:** try [`packs/example`](../packs/example/), then write your own: [writing a pack](guides/pack-authoring.md).
- **Every setting:** [config reference](reference/config.md) and the [`fushi` command reference](reference/cli.md).
- **How it keeps you safe:** [security model](security-model.md) and [concepts](concepts.md).
- **Running it day to day** (stopping, upgrades, restores, logs): the [runbook](runbook.md).
