// npx tsx test/autoTriageCron.test.ts — auto-triage runs in its own cron invocation
import { readFileSync } from "node:fs";
import { AUTO_TRIAGE_CRON_MAX_ITEMS, AUTO_TRIAGE_CRON_SCHEDULE, runAutoTriageCron } from "../src/jobs/autoTriageCron";
import { INVOCATION_SAFETY_MARGIN, INVOCATION_SUBREQUEST_CAP, TRIAGE_FIXED_COST, TRIAGE_PER_ITEM_WORST_CASE } from "../src/jobs/dailyRecipeDraftOutcome";

let fail = 0;
const eq = (label: string, a: unknown, b: unknown) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  if (!ok) fail += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : ` — got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`}`);
};

const summary = { enabled: true, approved: 2, rejected: 1, needsReview: 0, stayedPending: 0 };

(async () => {
  const limits: number[] = [];
  const records: unknown[] = [];
  const record = async (_env: unknown, run: unknown) => void records.push(run);

  await runAutoTriageCron({} as never, { triage: async (_e, max) => (limits.push(max as number), summary), record });
  eq("asks triage for the fixed cap, whatever the draft job spent", limits, [AUTO_TRIAGE_CRON_MAX_ITEMS]);
  eq("records a successful run", records[0], { jobName: "dailyAutoTriage", ok: true, itemsProcessed: 3 });

  records.length = 0;
  await runAutoTriageCron({} as never, { triage: async () => ({ ...summary, approved: 0, rejected: 0, skipped: "sanity gate" }), record });
  eq("records a skip", records[0], { jobName: "dailyAutoTriage", ok: true, itemsProcessed: 0, reason: "skipped", note: "skipped: sanity gate" });

  records.length = 0;
  await runAutoTriageCron({} as never, { triage: async () => { throw new Error("boom"); }, record });
  eq("records a failure and does not throw", records[0], { jobName: "dailyAutoTriage", ok: false, errorMessage: "boom" });

  eq(
    "cap fits one invocation's subrequest limit",
    AUTO_TRIAGE_CRON_MAX_ITEMS * TRIAGE_PER_ITEM_WORST_CASE + TRIAGE_FIXED_COST <= INVOCATION_SUBREQUEST_CAP - INVOCATION_SAFETY_MARGIN,
    true,
  );

  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const crons = toml.match(/^crons\s*=\s*\[(.*)\]/m)?.[1] ?? "";
  eq("schedule is a registered cron trigger", crons.includes(`"${AUTO_TRIAGE_CRON_SCHEDULE}"`), true);
  eq("schedule is not the draft job's", AUTO_TRIAGE_CRON_SCHEDULE === "0 7 * * *", false);

  console.log(fail === 0 ? "\nALL PASS" : `\n${fail} FAIL`);
  if (fail) process.exit(1);
})();
