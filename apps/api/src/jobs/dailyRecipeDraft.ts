/**
 * Daily recipe draft agent (HANDOFF_daily-recipe-draft-agent.md + gap-aware
 * addendum). Cloudflare Cron Trigger job: fetches inspiration, has OpenRouter
 * write an original recipe, computes a cost/nutrition preview, and inserts
 * into `recipe_drafts` as status:"pending". NEVER writes to `recipes` or
 * `recipe_cost` — those are only touched by the admin approve route.
 */
import type { Document } from "mongodb";
import type { CanonicalIngredient, CanonicalPriceCacheEntry, GapMatrixCell, GapTarget, MealSlot, Recipe, RecipeDraft, RecipeIngredient } from "@uiu/shared";
import { withDb, type DbEnv } from "../db";
import { buildPool } from "../services/mealPlanGenerator";
import {
  buildIdeaSpecs,
  computeGapMatrix,
  fetchExistingTitles,
  fetchSimilarityCorpus,
  findTitleMatch,
  finalizeDraftQueue,
  readDraftState,
  savePendingQueue,
  selectPriorityGapTargets,
  stripDairyFreeTagIfDairy,
  stripVegTagsIfMeat,
  ROTATION_CUISINES,
  ROTATION_DIETS,
  type DraftQueue,
  type IdeaSpec,
} from "../services/recipeDraftGenerator";
import {
  buildRefillSpecs,
  dayNumber,
  emptyStats,
  ideaOffset,
  onEmptyIdeaPage,
  IDEA_PAGE_SIZE,
  PEXELS_RESERVE,
  recordError,
  refillCount,
  SPOONACULAR_COST,
  SubrequestBudget,
  type DraftRunStats,
} from "./dailyRecipeDraftOutcome";
import { fetchSpoonacularIdeas, toSpoonacularDiet, toSpoonacularIntolerances, type SpoonacularEnv } from "../services/spoonacular";
import { draftRecipe, type OpenRouterEnv } from "../services/openrouter";
import { cleanCanonicalNamesForPrompt, sanitizeRecipeText } from "../services/recipeTextSanitize";
import { buildAliasIndex, resolve } from "../services/ingredientResolver";
import { costRecipe } from "../services/recipeCost";
import { computeRecipeNutrition } from "../services/nutritionGrams";
import { findRecipePhoto, usedPexelsIds, type PexelsEnv } from "../services/pexels";
import { findNearDuplicateRecipe, rankSimilarRecipes, type SimilarityRecipe } from "@uiu/shared";
import { findSameDishLLM } from "../services/sameDish";

/** How many similar existing titles go into the draft prompt's "do not write these" list. */
const AVOID_DISHES_IN_PROMPT = 15;

export interface DailyRecipeDraftEnv extends DbEnv, SpoonacularEnv, OpenRouterEnv, PexelsEnv {
  /** wrangler.toml [vars] — how many drafts/day, tunable without a redeploy. Defaults to 20 (pre-2026-10-08 behavior) if unset. */
  RECIPE_DRAFTS_PER_DAY?: string;
}

export interface DailyRecipeDraftSummary {
  dryRun: boolean;
  gapMatrix: GapMatrixCell[];
  priorityTargets: GapMatrixCell[];
  draftedTargets: GapTarget[];
  created: number;
  /**
   * Kept for admin API compatibility: specs (day's + refill) that ended without a draft for ANY
   * reason (dedup, API error, model output error), so not a pure dedup count despite the name.
   * Breakdown: stats.daySpecsSkipped / stats.refillSpecsSkipped + the dedup/error counts in `stats`.
   */
  skippedDuplicates: number;
  /** Dedup rule counts, real API errors, refill/budget usage — feeds classifyDraftRun() for cron_run_log. */
  stats: DraftRunStats;
  drafts: Array<{ title: string; sourceInspiration: string; gapTarget?: GapTarget }>;
  /** Batching status (see DEFAULT_DRAFTS_PER_DAY below) — normally one invocation drains the whole day's quota (RECIPE_DRAFTS_PER_DAY); the resume machinery only kicks in if the quota is ever raised above what one invocation can safely attempt under Cloudflare's subrequest cap. */
  batch: { attempted: number; remainingAfterThisRun: number; queueDate: string; alreadyCompletedToday: boolean };
}

/**
 * Fallback daily quota if RECIPE_DRAFTS_PER_DAY is unset (pre-2026-10-08
 * behavior: 20/day). Cloudflare enforces a per-invocation subrequest cap
 * (observed live 2026-08-04: exactly 50, "Too many subrequests by single
 * Worker invocation" fired 50 times when all 20 specs + their retries ran in
 * one go). Each spec can burn up to MAX_ATTEMPTS * 2 subrequests (1
 * Spoonacular fetch, occasionally doubled by its own 429 retry, + 1
 * OpenRouter draft call) — 2026-10-08: Jackie cut the daily quota to 3/day
 * (recipe_drafts backlog of 923 pending vs 207 live recipes was growing
 * faster than she could review), which conveniently also means one cron
 * fire now drains the ENTIRE day's quota in a single invocation
 * (3*(3*2)=18 subrequests, same headroom as before) — no more multi-fire
 * batching/resume needed day-to-day. The queue/resume machinery below is
 * kept intact (harmless no-op at quota<=BATCH_SIZE) in case the quota is
 * ever raised back above what one invocation can safely attempt.
 */
const DEFAULT_DRAFTS_PER_DAY = 20;

function ideaQuery(spec: IdeaSpec): { query: string; diet?: string; intolerances?: string; cuisine?: string } {
  // `diet` filter only for documented Spoonacular diets; "dairy free" goes in `intolerances` instead.
  // The word stays in the free-text query either way.
  if (spec.kind === "gap") {
    return { query: `${spec.slot} ${spec.dietary}`.trim(), diet: toSpoonacularDiet(spec.dietary), intolerances: toSpoonacularIntolerances(spec.dietary) };
  }
  return { query: `${spec.cuisine} ${spec.diet}`.trim(), diet: toSpoonacularDiet(spec.diet), intolerances: toSpoonacularIntolerances(spec.diet), cuisine: spec.cuisine };
}

export async function dailyRecipeDraft(env: DailyRecipeDraftEnv, dryRun = false): Promise<DailyRecipeDraftSummary> {
  const parsedQuota = env.RECIPE_DRAFTS_PER_DAY ? parseInt(env.RECIPE_DRAFTS_PER_DAY, 10) : NaN;
  const totalSpecs = Number.isFinite(parsedQuota) && parsedQuota > 0 ? parsedQuota : DEFAULT_DRAFTS_PER_DAY;
  const BATCH_SIZE = totalSpecs;

  const today = new Date().toISOString().slice(0, 10);
  const day = dayNumber(today);
  const pool = await buildPool(env);
  const gapMatrix = computeGapMatrix(pool);
  const priorityTargets = selectPriorityGapTargets(gapMatrix, 5);

  const state = await readDraftState(env);

  // Live 2026-08-04: 20 specs in one invocation reliably blew Cloudflare's
  // per-invocation subrequest cap (50/50 "Too many subrequests" failures).
  // A day's specs are now built once and drained BATCH_SIZE-at-a-time across
  // however many cron fires it takes — resume an in-progress queue for today
  // if one exists, otherwise build a fresh one (or no-op if today's already done).
  let queue: DraftQueue;
  if (!dryRun && state.completedDate === today) {
    return {
      dryRun,
      gapMatrix,
      priorityTargets,
      draftedTargets: [],
      created: 0,
      skippedDuplicates: 0,
      stats: emptyStats(),
      drafts: [],
      batch: { attempted: 0, remainingAfterThisRun: 0, queueDate: today, alreadyCompletedToday: true },
    };
  } else if (!dryRun && state.queue && state.queue.date === today && state.queue.specs.length > 0) {
    queue = state.queue;
  } else {
    const built = buildIdeaSpecs(priorityTargets, state, totalSpecs, day);
    queue = {
      date: today,
      specs: built.specs,
      draftedTargets: built.draftedTargets,
      nextCuisineIndex: built.nextState.lastCuisineIndex,
      nextDietIndex: built.nextState.lastDietIndex,
    };
  }

  // dryRun previews always run the full first batch of a fresh queue (never
  // resumes/persists) so a manual `?write=false` check still shows a
  // representative slice, same as before this batching change.
  const specs = queue.specs.slice(0, BATCH_SIZE);
  const remainingAfterThisRun = queue.specs.slice(BATCH_SIZE);
  const draftedTargets = queue.draftedTargets;

  const existingTitles = await fetchExistingTitles(env);
  const usedTitlesThisRun = [...existingTitles];
  // G1: near-duplicate check on the drafted recipe (title + ingredients) against public recipes + pending drafts,
  // plus the drafts made earlier in this run. G2: one shared set of used Pexels ids for this run.
  const similarityCorpus = await fetchSimilarityCorpus(env).catch(() => [] as SimilarityRecipe[]);
  const usedPhotos = await usedPexelsIds(env).catch(() => new Set<string>());

  const { canonicalNames, aliasIndex, ingredientsMap, priceMap, quarantinedNames } = await withDb(env, async (db) => {
    const ingredientsCol = db.collection<Document>("canonical_ingredients");
    const priceCol = db.collection<Document>("canonical_price_cache");
    const allIngredientDocs = (await ingredientsCol.find({}).toArray()) as unknown as CanonicalIngredient[];
    const allPriceDocs = (await priceCol.find({}).toArray()) as unknown as CanonicalPriceCacheEntry[];
    return {
      // Markup names (`_egg_`, `_celery_`) are left out: the prompt says "use verbatim", so the model copied them into recipes.
      canonicalNames: cleanCanonicalNamesForPrompt(allIngredientDocs.filter((d) => !d.quarantine).map((d) => d.canonical_name)),
      aliasIndex: await buildAliasIndex(ingredientsCol),
      ingredientsMap: new Map(allIngredientDocs.map((d) => [d.canonical_name, d])),
      priceMap: new Map(allPriceDocs.map((d) => [d.canonical_name, d])),
      quarantinedNames: new Set(allIngredientDocs.filter((d) => d.quarantine).map((d) => d.canonical_name.toLowerCase().trim())),
    };
  });
  const resolveFn = (rawName: string) => resolve(rawName, aliasIndex);

  const drafts: RecipeDraft[] = [];
  const summaryDrafts: DailyRecipeDraftSummary["drafts"] = [];
  let skippedDuplicates = 0;
  const stats = emptyStats();
  // One subrequest budget for the day's specs AND refill specs (see SUBREQUEST_BUDGET).
  const budget = new SubrequestBudget();
  let specsRun = 0;

  const runSpec = async (spec: IdeaSpec, isRefill = false): Promise<void> => {
    const i = specsRun++;
    const gapTarget = spec.kind === "gap" ? { slot: spec.slot as MealSlot, dietary: spec.dietary, countBefore: spec.countBefore } : undefined;

    // "Skip too-similar ideas, substitute another" (handoff) — up to
    // MAX_ATTEMPTS attempts per spec, each pulling a fresh Spoonacular batch
    // at a different offset, before this spec's slot in today's 20 is given
    // up on. Observed live 2026-07-31: raising this from 3->5 did not close
    // the gap (16/20 -> 15/20) — the shortfall is corpus/model variance for
    // niche gap combos, not an attempt-count problem. Reverted 5->3 on
    // 2026-08-05 as part of the subrequest-cap fix (each attempt costs up to
    // 2 subrequests; 3 attempts * BATCH_SIZE(3) keeps a single invocation
    // well under Cloudflare's 50 subrequest cap — see BATCH_SIZE comment).
    // 2026-11-08: + 1 same-dish check call per attempt → worst case 3 specs * 3 attempts * 4 + 3 Pexels = 39 < 50.
    let idea: { title: string; summary: string } | null = null;
    let drafted: Awaited<ReturnType<typeof draftRecipe>> | null = null;

    const MAX_ATTEMPTS = 3;
    let emptyAtAttempt: number | null = null; // see ideaOffset: after an empty page only unread earlier pages are tried
    for (let attempt = 0; attempt < MAX_ATTEMPTS && !drafted; attempt++) {
      const offset = ideaOffset({ day, specIndex: i, attempt, emptyAtAttempt });
      if (offset === null) break; // no unread page left for this query: don't re-fetch a page already seen
      if (!budget.canAttempt()) {
        stats.budgetExhausted = true;
        break;
      }
      // Spacing calls out avoids RapidAPI's free-tier per-second throttling
      // (observed live 2026-07-31 as 429s when requests fire back-to-back) —
      // distinct from fetchSpoonacularIdeas' own single-retry-on-429 backoff.
      if (i > 0 || attempt > 0) await new Promise((resolve) => setTimeout(resolve, 400));

      idea = null;
      try {
        const q = ideaQuery(spec);
        budget.charge(SPOONACULAR_COST);
        const ideas = await fetchSpoonacularIdeas(env, { ...q, number: IDEA_PAGE_SIZE, offset });
        for (const candidate of ideas) {
          const match = findTitleMatch(candidate.title, usedTitlesThisRun);
          if (!match) {
            idea = candidate;
            break;
          }
          stats.ideaSkips[match.rule] += 1;
          console.log("[uiu-api] dedup skip (idea):", JSON.stringify({ candidate: candidate.title, matchedTitle: match.matchedTitle, rule: match.rule }));
        }
        if (ideas.length === 0) {
          stats.emptyIdeaBatches += 1;
          const empty = onEmptyIdeaPage(emptyAtAttempt, attempt);
          emptyAtAttempt = empty.emptyAtAttempt;
          if (empty.stop) break; // fallback page empty: later fallback pages are empty too
        }
        if (!idea && ideas.length > 0 && attempt === MAX_ATTEMPTS - 1) idea = ideas[0]!; // last attempt: best-effort fallback, still logged as a real inspiration
      } catch (err) {
        recordError(stats, "spoonacular", err);
        console.error("[uiu-api] spoonacular fetch failed for spec", JSON.stringify(spec), "attempt", attempt, err instanceof Error ? err.message : String(err));
      }
      if (!idea) continue;

      try {
        // 2026-11-08: the first auto-triage rejected 9/10 drafts as same_dish (salmon crêpe drafted 3x in 10 days).
        // Tell the model which similar dishes already exist (public + pending + this run) so it steers away up front.
        const avoidDishes = rankSimilarRecipes({ title: idea.title, ingredientNames: [] }, similarityCorpus, AVOID_DISHES_IN_PROMPT).map((r) => r.title);
        budget.charge(1);
        const rawCandidate = await draftRecipe(env, {
          dishIdea: idea.title,
          avoidDishes,
          cuisineHint: spec.kind === "rotation" ? spec.cuisine : undefined,
          dietHint: spec.kind === "rotation" ? spec.diet : undefined,
          canonicalNames,
          gapConstraint: spec.kind === "gap" ? { slot: spec.slot, dietary: spec.dietary } : undefined,
        });
        // 2026-11-09: fix `_egg_` / `tomatoe` before anything else sees the text; reject other `_word_` markup.
        const sanitized = sanitizeRecipeText(rawCandidate);
        if (sanitized.changes.length > 0) {
          console.log("[uiu-api] draft text fixed:", JSON.stringify({ candidate: rawCandidate.title, fields: sanitized.changes.map((c) => c.field) }));
        }
        if (sanitized.unknownPlaceholders.length > 0) {
          stats.draftSkips.placeholder += 1;
          console.log("[uiu-api] draft skip (placeholder):", JSON.stringify({ candidate: rawCandidate.title, placeholders: sanitized.unknownPlaceholders }));
          continue; // substitute another idea next attempt
        }
        // Food safety: a "dairy-free" tag only comes from the model. Strip it when an ingredient
        // looks like dairy (same keyword list as the Meal Planner allergen filter; false strips are OK).
        const dairyCheck = stripDairyFreeTagIfDairy(sanitized.recipe);
        if (dairyCheck.stripped) {
          console.log("[uiu-api] dairy-free tag removed:", JSON.stringify({ candidate: sanitized.recipe.title, matched: dairyCheck.matched }));
        }
        // Same idea for "vegetarian" / "vegan": strip them when an ingredient is obvious meat / fish.
        const vegCheck = stripVegTagsIfMeat(dairyCheck.recipe);
        if (vegCheck.stripped) {
          console.log("[uiu-api] vegetarian/vegan tag removed:", JSON.stringify({ candidate: sanitized.recipe.title, matched: vegCheck.matched }));
        }
        const candidate = vegCheck.recipe;
        const draftedMatch = findTitleMatch(candidate.title, usedTitlesThisRun);
        if (draftedMatch) {
          stats.draftSkips[draftedMatch.rule] += 1;
          console.log("[uiu-api] dedup skip (drafted):", JSON.stringify({ candidate: candidate.title, matchedTitle: draftedMatch.matchedTitle, rule: draftedMatch.rule }));
          continue; // substitute another idea next attempt, per handoff
        }
        const near = findNearDuplicateRecipe({ title: candidate.title, ingredientNames: candidate.ingredients.map((g) => g.name) }, similarityCorpus);
        if (near) {
          stats.draftSkips.near_duplicate += 1;
          console.log("[uiu-api] dedup skip (near-duplicate):", JSON.stringify({ candidate: candidate.title, ...near }));
          continue; // substitute another idea next attempt
        }
        // Same AI same-dish check auto-triage uses (services/sameDish.ts), so renamed repeats never reach the queue.
        // On API failure keep the draft — auto-triage re-checks before anything goes public.
        const candidateSim = { title: candidate.title, ingredientNames: candidate.ingredients.map((g) => g.name) };
        budget.charge(1);
        const sameDish = await findSameDishLLM(env, candidateSim, similarityCorpus).catch((err) => {
          stats.sameDishCheckErrors += 1;
          console.error("[uiu-api] same-dish check failed (draft kept):", candidate.title, err instanceof Error ? err.message : String(err));
          return null;
        });
        if (sameDish) {
          stats.draftSkips.same_dish += 1;
          console.log("[uiu-api] dedup skip (same-dish):", JSON.stringify({ candidate: candidate.title, ...sameDish }));
          continue; // substitute another idea next attempt
        }
        drafted = candidate;
      } catch (err) {
        recordError(stats, "openrouter", err);
        console.error("[uiu-api] OpenRouter draft failed for idea", idea.title, "attempt", attempt, err instanceof Error ? err.message : String(err));
      }
    }

    if (!idea || !drafted) {
      skippedDuplicates += 1;
      if (isRefill) stats.refillSpecsSkipped += 1;
      else stats.daySpecsSkipped += 1;
      return;
    }
    usedTitlesThisRun.push(drafted.title);
    similarityCorpus.push({ title: drafted.title, ingredientNames: drafted.ingredients.map((g) => g.name) });

    const ingredients: RecipeIngredient[] = drafted.ingredients.map((ing) => ({
      name: ing.name,
      quantity: ing.quantity,
      unit: ing.unit,
    }));

    const costInput = { ingredients, servings: drafted.servings } as unknown as Recipe;
    const cost = costRecipe(costInput, resolveFn, ingredientsMap, priceMap, quarantinedNames);

    // Nutrition has its own gram conversion (nutritionGrams.ts) — independent of price, counts ml / pc lines.
    const { nutrition } = computeRecipeNutrition(ingredients, drafted.servings, resolveFn, ingredientsMap);

    // Fetch the photo at creation time (HANDOFF_recipe-image-gaps.md §2) — lets the review
    // UI show an image before approve, and lets approve reuse it instead of re-calling Pexels.
    budget.charge(PEXELS_RESERVE);
    const imageUrl = await findRecipePhoto(env, drafted.title, { used: usedPhotos }).catch(() => null);

    const draft: RecipeDraft = {
      _id: "",
      title: drafted.title,
      description: drafted.description,
      ingredients,
      steps: drafted.steps,
      tags: drafted.tags,
      mealType: drafted.mealType,
      servings: drafted.servings,
      prepTimeMinutes: drafted.prepTimeMinutes,
      cookTimeMinutes: drafted.cookTimeMinutes,
      nutrition,
      status: "pending",
      createdAt: new Date().toISOString(),
      sourceInspiration: idea.title,
      gapTarget,
      costPreview: cost.basket > 0
        ? { basket: cost.basket, currency: "GBP", perServing: cost.perServing, adjustedCoveragePct: cost.adjustedCoveragePct }
        : null,
      imageUrl,
    };
    drafts.push(draft);
    summaryDrafts.push({ title: draft.title, sourceInspiration: draft.sourceInspiration, gapTarget: draft.gapTarget });
  };

  for (const spec of specs) await runSpec(spec);

  // Refill (2026-11-24): when dedup leaves the run short of its target, try fresh rotation
  // specs — at most MAX_REFILL_ROUNDS rounds / MAX_REFILL_SPECS specs, and only while the
  // shared SubrequestBudget still fits a worst-case attempt, and never after an API error.
  // No infinite loop; the draft job's worst case is unchanged (triage gets the leftover, see index.ts).
  const target = specs.length;
  for (;;) {
    const count = refillCount({ target, created: drafts.length, roundsDone: stats.refillRounds, refillSpecsSoFar: stats.refillSpecs, budget, apiErrorCount: stats.errorCount });
    if (count === 0) {
      if (drafts.length < target && stats.errorCount === 0 && !budget.canAttempt()) stats.budgetExhausted = true;
      break;
    }
    const refill = buildRefillSpecs(ROTATION_CUISINES, ROTATION_DIETS, state.lastCuisineIndex, state.lastDietIndex, queue.specs.length + stats.refillSpecs, count);
    stats.refillRounds += 1;
    stats.refillSpecs += refill.length;
    console.log("[uiu-api] dailyRecipeDraft refill round:", JSON.stringify({ round: stats.refillRounds, specs: refill, created: drafts.length, target, subrequestsUsed: budget.used }));
    for (const spec of refill) {
      if (drafts.length >= target) break;
      if (stats.errorCount > 0) break; // API error mid-round: don't run the rest of this round
      await runSpec(spec, true);
    }
  }
  stats.subrequestsUsed = budget.used;

  if (!dryRun && drafts.length > 0) {
    await withDb(env, async (db) => {
      await db.collection("recipe_drafts").insertMany(
        drafts.map(({ _id, ...rest }) => rest) as unknown as Document[],
      );
    });
  }
  if (!dryRun) {
    if (remainingAfterThisRun.length > 0) {
      await savePendingQueue(env, { ...queue, specs: remainingAfterThisRun });
    } else {
      await finalizeDraftQueue(
        env,
        { lastCuisineIndex: queue.nextCuisineIndex, lastDietIndex: queue.nextDietIndex },
        { date: today, targets: draftedTargets },
      );
    }
  }

  return {
    dryRun,
    gapMatrix,
    priorityTargets,
    draftedTargets,
    created: drafts.length,
    skippedDuplicates,
    stats,
    drafts: summaryDrafts,
    batch: { attempted: specs.length, remainingAfterThisRun: remainingAfterThisRun.length, queueDate: today, alreadyCompletedToday: false },
  };
}
