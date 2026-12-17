import test from "node:test";
import assert from "node:assert/strict";
import { waitForSuccessfulCi } from "../tools/wait-for-successful-ci.mjs";

const SHA = "013b18707e5fa1975edd1605529536f433082395";
const run = (overrides = {}) => ({
  databaseId: 123,
  headSha: SHA,
  event: "push",
  status: "completed",
  conclusion: "success",
  ...overrides,
});

test("waits for the exact main push CI run to complete successfully", async () => {
  let clock = 0;
  let polls = 0;
  const result = await waitForSuccessfulCi({
    sha: SHA,
    timeoutMs: 100,
    pollMs: 10,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    listRuns: async () => {
      polls += 1;
      return polls < 3
        ? [run({ status: "in_progress", conclusion: null })]
        : [run()];
    },
  });
  assert.equal(result.databaseId, 123);
  assert.equal(polls, 3);
});

test("ignores successful runs for another SHA or a pull_request event", async () => {
  let clock = 0;
  await assert.rejects(
    waitForSuccessfulCi({
      sha: SHA,
      timeoutMs: 20,
      pollMs: 10,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      listRuns: async () => [
        run({ headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
        run({ event: "pull_request" }),
      ],
    }),
    /Timed out waiting for a successful push CI run/,
  );
});

test("fails closed when all exact-commit CI runs have completed unsuccessfully", async () => {
  await assert.rejects(
    waitForSuccessfulCi({
      sha: SHA,
      listRuns: async () => [run({ conclusion: "failure" })],
    }),
    /completed without success/,
  );
});

test("keeps waiting when a retry is queued even if an earlier run failed", async () => {
  let clock = 0;
  let polls = 0;
  const result = await waitForSuccessfulCi({
    sha: SHA,
    timeoutMs: 100,
    pollMs: 10,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    listRuns: async () => {
      polls += 1;
      return polls === 1
        ? [run({ databaseId: 1, conclusion: "failure" }), run({ databaseId: 2, status: "queued", conclusion: null })]
        : [run({ databaseId: 2 })];
    },
  });
  assert.equal(result.databaseId, 2);
  assert.equal(polls, 2);
});

test("rejects malformed commit SHAs and invalid run responses", async () => {
  await assert.rejects(
    waitForSuccessfulCi({ sha: "not-a-sha", listRuns: async () => [] }),
    /full lowercase commit SHA/,
  );
  await assert.rejects(
    waitForSuccessfulCi({ sha: SHA, listRuns: async () => null }),
    /response must be an array/,
  );
});
