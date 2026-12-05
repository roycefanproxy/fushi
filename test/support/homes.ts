// The homes a test's runner call names (RunOptions.homes is required, so a caller can't leave FUSHI's
// runtime home to a default): this user's home and FUSHI's default runtime home. A test of the home's rules
// makes its own.
import { homedir } from "node:os";
import { join } from "node:path";

export const HOMES = { home: homedir(), fushiHome: join(homedir(), ".fushi") };
