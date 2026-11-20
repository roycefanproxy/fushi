# Security

FUSHI runs tools and code on its owner's machine on behalf of chat messages, so a hole in its policy layer matters. Examples include:
- a way past the tool guard, the sandbox or an approval card;
- a reply check that leaks code or secrets;
- a chat member reaching another chat's sessions.

## Reporting

Please report it privately: on GitHub, go to **Security → Report a vulnerability** on this repository. Don't open a public issue.

Include:
- what you did;
- what FUSHI did;
- the version (`fushi status` prints it).

You'll get an answer within a week. A fix ships as a patch release, which installations take with `/fushi upgrade`.

## Supported versions

Only the newest release gets fixes.
