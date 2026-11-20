### ACL administration details [M0]

- Hot reload with validation: `fushid` keeps the ACL in memory, watches the file plus an mtime check per event, and swaps atomically. An invalid file keeps the last good version and DMs the owner; no valid ACL at startup means fail closed.
- Checks run at action time, so revocation stops work in flight: a removed chat can't receive a finished result, and stale approval cards stop working.
- Setup-card clicks and the ACL owner commands (`/fushi allow`, `/fushi ignore`, `/fushi alert-source`, `/fushi mode`, `/fushi kind`, `/fushi name`) change the ACL file the way an edit at the terminal would: the new version is validated first, written atomically with its comments kept and hot reloaded, and one that fails validation is refused, with the reason in the owner's DM.
- An approval releases exactly the recorded action (the guard lets the held call run with its recorded input in the asking session's sandbox), never anything the model sends later; only the owner's verified click counts, and a console approval must quote the recorded action's hash.

| Change | Restart? |
|---|---|
| Chat, person, alert source, mode, kind or handle, adding the bot to a group, the repo registry, company and doc hosts | No |
| A profile's sandbox or tool settings | New sessions with that profile |
| New profile or new persona | New profile / new process |
| `fushid` code | Daemon |
