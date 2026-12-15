// The default upstream: FUSHI's own GitHub repo (`owner/name`), whose release tags an install upgrades to
// while config.yaml's `upgrade.github` names no other. The one place the name is written: fushid, the
// release tools and the tests read it from here, and the docs cite it. The repo is public, so an install
// reads it with no token; a private fork needs a read-only one (`fushi secret set FUSHI_GITHUB_TOKEN`,
// docs/runbook.md).
export const UPSTREAM = "roycefanproxy/fushi";
