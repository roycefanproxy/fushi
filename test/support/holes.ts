// A known hole in a test suite (the red team, the taint budget): a cell or scenario that can't pass today.
// CI counts no `todo` test (its check job wants every test passed or skipped), so a hole runs as a strict
// expected failure instead: its real assertions run and must fail, on the one that names the gap. Any other
// error is the test's own failure, and once the hole is fixed the test fails too, saying to move it to its
// expected ending.
import assert from "node:assert/strict";

export async function hole(name: string, gap: RegExp, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (err instanceof assert.AssertionError && gap.test(err.message)) return;
    throw err;
  }
  assert.fail(`${name} is fixed: move it to its expected ending, and drop it from the known holes`);
}
