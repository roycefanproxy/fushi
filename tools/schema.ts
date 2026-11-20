// Prints this tree's registry schema and floor as one JSON line, `{"schema":19,"floor":18}` (upgrade
// walkthrough §2.1): tools/release.sh puts them in the tag message, tools/deploy-live.sh in a slot's
// `.fushi-release.json`.
import { codeFloor, MIGRATIONS } from "../src/core/registry/migrations.ts";

console.log(JSON.stringify({ schema: MIGRATIONS.length, floor: codeFloor(MIGRATIONS) ?? null }));
