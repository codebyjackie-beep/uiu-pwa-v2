/**
 * Auto-triage in its own cron invocation (2026-12-23).
 *
 * It used to run after dailyRecipeDraft inside the 07:00 invocation and got only the subrequests
 * the draft job left over. When the draft job used its full budget (39), triage got 0 items and
 * was skipped (cron_run_log "skipped_budget": 11-26, 12-04, 12-07, 12-18).
 */
import { recordCronRun } from "../services/cronHealthMonitor";
import { dailyAutoTriage, type DailyAutoTriageEnv, type DailyAutoTriageSummary } from "./dailyAutoTriage";

/** Shares the 09:00 UTC trigger with the light daily clean-up jobs, two hours after the draft job. */
export const AUTO_TRIAGE_CRON_SCHEDULE = "0 9 * * *";
/** About one day's worth of new drafts. Also fits the 50-subrequest cap next to the clean-up jobs. */
export const AUTO_TRIAGE_CRON_MAX_ITEMS = 3;

type RunRecord = Parameters<typeof recordCronRun>[1];

interface Deps {
  triage: (env: DailyAutoTriageEnv, maxItems: number) => Promise<DailyAutoTriageSummary>;
  record: (env: DailyAutoTriageEnv, run: RunRecord) => Promise<void>;
}

const defaultDeps: Deps = { triage: dailyAutoTriage, record: (env, run) => recordCronRun(env, run) };

export async function runAutoTriageCron(env: DailyAutoTriageEnv, deps: Deps = defaultDeps): Promise<void> {
  let run: RunRecord;
  try {
    const t = await deps.triage(env, AUTO_TRIAGE_CRON_MAX_ITEMS);
    console.log("[uiu-api] cron dailyAutoTriage:", JSON.stringify(t));
    run = {
      jobName: "dailyAutoTriage",
      ok: true,
      itemsProcessed: t.approved + t.rejected + t.needsReview,
      ...(t.skipped ? { reason: "skipped", note: `skipped: ${t.skipped}` } : {}),
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error("[uiu-api] cron dailyAutoTriage failed:", errorMessage);
    run = { jobName: "dailyAutoTriage", ok: false, errorMessage };
  }
  await deps.record(env, run).catch(() => {});
}
