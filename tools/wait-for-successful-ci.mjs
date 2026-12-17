import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";

const ACTIVE_STATUSES = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

export async function waitForSuccessfulCi({
  listRuns,
  sha,
  timeoutMs = 20 * 60 * 1000,
  pollMs = 15 * 1000,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (typeof listRuns !== "function") throw new TypeError("listRuns must be a function");
  if (!/^[0-9a-f]{40}$/.test(sha || "")) throw new TypeError("sha must be a full lowercase commit SHA");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError("timeoutMs must be positive");
  if (!Number.isFinite(pollMs) || pollMs <= 0) throw new TypeError("pollMs must be positive");

  const deadline = now() + timeoutMs;
  while (true) {
    const runs = await listRuns();
    if (!Array.isArray(runs)) throw new TypeError("GitHub CI run response must be an array");

    // Only a CI run triggered by a push for this exact commit can authorize a
    // production package. PR merge refs, other commits and unrelated workflows
    // are deliberately ignored.
    const matching = runs.filter((run) => run && run.headSha === sha && run.event === "push");
    const successful = matching.find((run) => run.status === "completed" && run.conclusion === "success");
    if (successful) return successful;

    const active = matching.filter((run) => ACTIVE_STATUSES.has(run.status));
    if (active.length > 0) {
      // Keep waiting while any exact-commit CI attempt is still running. A
      // previous failed attempt must not mask a later in-flight retry.
    } else if (matching.some((run) => run.status === "completed")) {
      const outcomes = matching
        .filter((run) => run.status === "completed")
        .map((run) => `#${run.databaseId ?? "unknown"}=${run.conclusion ?? "unknown"}`)
        .join(", ");
      throw new Error(`CI for exact commit ${sha} completed without success (${outcomes}).`);
    }

    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for a successful push CI run for exact commit ${sha} after ${timeoutMs}ms.`);
    }
    await sleep(Math.min(pollMs, remaining));
  }
}

async function main() {
  const sha = process.env.GITHUB_SHA;
  const repo = process.env.GH_REPO;
  if (!repo) throw new Error("GH_REPO is required");
  const timeoutSeconds = Number(process.env.CI_WAIT_TIMEOUT_SECONDS || 1200);
  const pollSeconds = Number(process.env.CI_WAIT_POLL_SECONDS || 15);

  const result = await waitForSuccessfulCi({
    sha,
    timeoutMs: timeoutSeconds * 1000,
    pollMs: pollSeconds * 1000,
    listRuns: () => {
      const output = execFileSync("gh", [
        "run", "list",
        "--repo", repo,
        "--workflow", "ci.yml",
        "--commit", sha,
        "--limit", "100",
        "--json", "databaseId,headSha,event,conclusion,status",
      ], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
      return JSON.parse(output);
    },
  });
  console.log(`Successful push CI run #${result.databaseId} verified for exact commit ${sha}.`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
