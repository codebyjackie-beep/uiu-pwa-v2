/**
 * Gap-aware rotation for the daily recipe draft agent
 * (HANDOFF_daily-recipe-draft-agent.md + gap-aware addendum, 2026-07-30/31).
 *
 * Reuses buildPool()/DIETARY_FILTERS/SLOT_ORDER from mealPlanGenerator.ts
 * (DRY, per the addendum) rather than re-deriving pool eligibility here.
 */
import type { SimilarityRecipe } from "@uiu/shared";
import type { Document } from "mongodb";
import type { GapMatrixCell, GapTarget, MealSlot } from "@uiu/shared";
import { ALLERGEN_KEYWORDS, DIETARY_FILTERS, SLOT_ORDER, type PoolRecipe } from "./mealPlanGenerator";
import { withDb, type DbEnv } from "../db";

const DIETARY_KEYS = Object.keys(DIETARY_FILTERS);

/** 4 meal slots x 10 DIETARY_FILTERS keys = 40 cells. Allergens deliberately excluded (see addendum). */
export function computeGapMatrix(pool: PoolRecipe[]): GapMatrixCell[] {
  const cells: GapMatrixCell[] = [];
  for (const slot of SLOT_ORDER) {
    for (const dietary of DIETARY_KEYS) {
      const fn = DIETARY_FILTERS[dietary]!;
      const count = pool.filter((r) => r.mealSlots.has(slot) && fn(r)).length;
      cells.push({ slot, dietary, count });
    }
  }
  return cells;
}

/**
 * Ascending sort, lowest 5 selected as priority gap targets — ties at the
 * 5th-place boundary all qualify (no arbitrary cut to exactly 5), per the
 * addendum. Returned array may therefore have more than 5 entries; callers
 * that need a fixed draft quota should slice deterministically off the front
 * (stable sort keeps ties in matrix iteration order: slot then dietary).
 */
export function selectPriorityGapTargets(matrix: GapMatrixCell[], n = 5): GapMatrixCell[] {
  const sorted = [...matrix].sort((a, b) => a.count - b.count);
  if (sorted.length <= n) return sorted;
  const boundaryCount = sorted[n - 1]!.count;
  return sorted.filter((c) => c.count <= boundaryCount);
}

// ---------------------------------------------------------------------------
// Rotation state (collection: recipe_draft_state — single doc)
// ---------------------------------------------------------------------------

export const ROTATION_CUISINES = [
  "italian", "mexican", "chinese", "japanese", "indian", "french", "thai",
  "mediterranean", "american", "korean", "spanish", "vietnamese", "greek",
  "british", "middle eastern",
  // 2026-12: more cuisines to widen the idea pool. Append only (persisted indices point into this list);
  // every value is in Spoonacular's documented complexSearch `cuisine` list.
  "caribbean", "irish", "german", "latin american", "eastern european",
];

export const ROTATION_DIETS = [
  "vegetarian", "vegan", "gluten free", "dairy free", "pescatarian", "paleo",
  "ketogenic", "balanced", "high protein", "low fat",
];

/**
 * A day's worth of idea specs (20), persisted so a single cron fire only has
 * to burn Spoonacular/OpenRouter subrequests on a small slice of them —
 * see `DraftQueue` below and the batching logic in dailyRecipeDraft.ts.
 */
export interface DraftQueue {
  date: string; // YYYY-MM-DD (UTC) the queue was built for
  specs: IdeaSpec[]; // remaining, not-yet-attempted specs
  draftedTargets: GapTarget[]; // the day's 5 gap targets, fixed when the queue was built
  nextCuisineIndex: number; // rotation indices to commit once the queue drains to empty
  nextDietIndex: number;
}

export interface DraftStateDoc {
  lastCuisineIndex: number;
  lastDietIndex: number;
  gapTargetHistory: Array<{ date: string; targets: GapTarget[] }>;
  queue?: DraftQueue;
  completedDate?: string; // YYYY-MM-DD of the last day whose queue fully drained
}

const DEFAULT_STATE: DraftStateDoc = { lastCuisineIndex: -1, lastDietIndex: -1, gapTargetHistory: [] };

export async function readDraftState(env: DbEnv): Promise<DraftStateDoc> {
  return withDb(env, async (db) => {
    const doc = (await db.collection("recipe_draft_state").findOne({})) as Document | null;
    if (!doc) return { ...DEFAULT_STATE };
    return {
      lastCuisineIndex: (doc.lastCuisineIndex as number) ?? -1,
      lastDietIndex: (doc.lastDietIndex as number) ?? -1,
      gapTargetHistory: (doc.gapTargetHistory as DraftStateDoc["gapTargetHistory"]) ?? [],
      queue: (doc.queue as DraftQueue | undefined) ?? undefined,
      completedDate: (doc.completedDate as string | undefined) ?? undefined,
    };
  });
}

/** Persists the remaining queue for today without touching rotation indices or gapTargetHistory — those only commit once the queue fully drains (see `finalizeDraftQueue`). */
export async function savePendingQueue(env: DbEnv, queue: DraftQueue): Promise<void> {
  await withDb(env, async (db) => {
    await db.collection("recipe_draft_state").updateOne(
      {},
      { $set: { queue, updatedAt: new Date().toISOString() } },
      { upsert: true },
    );
  });
}

/** Called once, when a day's queue has just drained to zero specs remaining: commits the rotation indices, appends the gapTargetHistory entry, marks today complete, and clears the queue. */
export async function finalizeDraftQueue(
  env: DbEnv,
  nextState: { lastCuisineIndex: number; lastDietIndex: number },
  gapTargetHistoryEntry: { date: string; targets: GapTarget[] },
): Promise<void> {
  await withDb(env, async (db) => {
    await db.collection("recipe_draft_state").updateOne(
      {},
      {
        $set: {
          lastCuisineIndex: nextState.lastCuisineIndex,
          lastDietIndex: nextState.lastDietIndex,
          completedDate: gapTargetHistoryEntry.date,
          updatedAt: new Date().toISOString(),
        },
        $unset: { queue: "" },
        $push: { gapTargetHistory: gapTargetHistoryEntry } as unknown as Document,
      },
      { upsert: true },
    );
  });
}

// ---------------------------------------------------------------------------
// Idea specs: what to ask Spoonacular/OpenRouter for, one per draft slot in
// today's quota of 20 (5 gap-target + 15 general rotation).
// ---------------------------------------------------------------------------

export interface GapIdeaSpec {
  kind: "gap";
  slot: MealSlot;
  dietary: string;
  countBefore: number;
}

export interface RotationIdeaSpec {
  kind: "rotation";
  cuisine: string;
  diet: string;
}

export type IdeaSpec = GapIdeaSpec | RotationIdeaSpec;

function mod(n: number, len: number): number {
  return ((n % len) + len) % len;
}

/**
 * One day's step of the persisted rotation pointer: cuisine +1 every call; diet +1 only when the
 * cuisine pointer wraps (odometer), so every (cuisine, diet) pair comes up once per
 * cuisines.length * diets.length calls. -1 (fresh state) starts both at 0. Out-of-range values
 * (e.g. after a list length change) are normalised, never left as an undefined lookup.
 */
export function advanceRotation(
  lastCuisineIndex: number,
  lastDietIndex: number,
  cuisineCount: number = ROTATION_CUISINES.length,
  dietCount: number = ROTATION_DIETS.length,
): { cuisineIndex: number; dietIndex: number } {
  const rawNext = lastCuisineIndex + 1;
  const cuisineIndex = mod(rawNext, cuisineCount);
  const wrapped = lastCuisineIndex >= 0 && rawNext >= cuisineCount;
  const dietIndex = lastDietIndex < 0 ? 0 : mod(lastDietIndex + (wrapped ? 1 : 0), dietCount);
  return { cuisineIndex, dietIndex };
}

/**
 * Builds today's 20 idea specs: up to 5 gap-target specs (1 per priority
 * combo, taken cyclically from a day-rotated start in the priority list) + the
 * remainder (always 15, since the gap quota never exceeds 5) from general
 * cuisine x diet rotation, stepping cuisine +7 / diet +1 per spec within the
 * call so specs in the same run don't repeat the same combo.
 *
 * The persisted cuisine pointer (nextState.lastCuisineIndex) advances by exactly +1 (mod
 * length) per *call*, independent of rotationCount (the diet pointer follows the odometer rule below) — NOT by however many
 * times the in-call loop incremented it. Confirmed live 2026-07-31:
 * rotationCount (15) happened to equal ROTATION_CUISINES.length (15), so
 * advancing the persisted index by the loop's own running total meant
 * lastCuisineIndex silently returned to its starting value on every call
 * (15 increments mod 15 = 0 net movement) — the exact "rotation never
 * actually rotates" bug class the addendum calls out for Max's pillar
 * rotation, reproduced here by numeric coincidence rather than a missing
 * increment. Decoupling the persisted advance from the in-call cycle length
 * makes it immune to any future coincidence between quota size and array length.
 *
 * 2026-12 (idea pool widening):
 * - Diet is no longer stepped in lockstep with cuisine. With both at +1/day over lists of
 *   15 and 10 only lcm(15,10)=30 of the 150 pairs were ever reachable. The diet pointer now
 *   works like an odometer: it moves +1 only when the cuisine pointer wraps past the end, so
 *   spec 0 alone walks through every (cuisine, diet) pair. Cuisine still moves exactly +1 per call.
 * - Extra rotation specs in the same call use cuisine +7*j / diet +j, so a day's 2nd spec is not
 *   simply tomorrow's 1st spec.
 * - `day` (days since epoch, see `dayNumber`) rotates which priority gap targets are used when
 *   the gap quota is smaller than the priority list, so a quota of 1 no longer repeats the same
 *   lowest cell every day. day = 0 keeps the old front slice.
 */
export function buildIdeaSpecs(
  priorityTargets: GapMatrixCell[],
  state: DraftStateDoc,
  totalSpecs: number = 20,
  day: number = 0,
): { specs: IdeaSpec[]; nextState: DraftStateDoc; draftedTargets: GapTarget[] } {
  const gapQuota = Math.max(0, Math.min(5, Math.min(priorityTargets.length, Math.round(totalSpecs / 4))));
  const gapStart = priorityTargets.length > 0 ? mod(day, priorityTargets.length) : 0;
  const gapTargets = Array.from({ length: gapQuota }, (_, j) => priorityTargets[(gapStart + j) % priorityTargets.length]!);
  const gapSpecs: GapIdeaSpec[] = gapTargets.map((t) => ({ kind: "gap", slot: t.slot, dietary: t.dietary, countBefore: t.count }));

  const { cuisineIndex: nextCuisineIdx, dietIndex: nextDietIdx } = advanceRotation(state.lastCuisineIndex, state.lastDietIndex);

  const rotationCount = totalSpecs - gapSpecs.length;
  const rotationSpecs: RotationIdeaSpec[] = [];
  for (let j = 0; j < rotationCount; j++) {
    rotationSpecs.push({
      kind: "rotation",
      cuisine: ROTATION_CUISINES[(nextCuisineIdx + 7 * j) % ROTATION_CUISINES.length]!,
      diet: ROTATION_DIETS[(nextDietIdx + j) % ROTATION_DIETS.length]!,
    });
  }

  const draftedTargets: GapTarget[] = gapTargets.map((t) => ({ slot: t.slot, dietary: t.dietary, countBefore: t.count }));

  return {
    specs: [...gapSpecs, ...rotationSpecs],
    nextState: { ...state, lastCuisineIndex: nextCuisineIdx, lastDietIndex: nextDietIdx },
    draftedTargets,
  };
}

// ---------------------------------------------------------------------------
// Dairy-free tag guard (food safety): zero subrequests, runs on every new draft.
// ---------------------------------------------------------------------------

/** Same `includes` rule as the dairy-free filters (DIETARY_FILTERS, web recipeFilters), plus "_" spellings. */
function isDairyFreeTag(tag: unknown): boolean {
  if (typeof tag !== "string") return false;
  return tag.toLowerCase().replace(/[-_]/g, " ").replace(/\s+/g, " ").includes("dairy free");
}

/**
 * Removes any "dairy-free" tag when an ingredient name contains a milk keyword from
 * ALLERGEN_KEYWORDS.milk (substring match, so "coconut milk" / "peanut butter" also strip it —
 * a missing tag is far less harmful than a wrong one). Other tags and the recipe are unchanged.
 */
export function stripDairyFreeTagIfDairy<T extends { tags: string[]; ingredients: Array<{ name: string }> }>(
  recipe: T,
): { recipe: T; stripped: boolean; matched: string[] } {
  if (!recipe.tags.some(isDairyFreeTag)) return { recipe, stripped: false, matched: [] };
  const matched = recipe.ingredients
    .map((g) => (typeof g?.name === "string" ? g.name : ""))
    .filter((name) => name && ALLERGEN_KEYWORDS.milk.some((k) => name.toLowerCase().includes(k)));
  if (matched.length === 0) return { recipe, stripped: false, matched: [] };
  return { recipe: { ...recipe, tags: recipe.tags.filter((t) => !isDairyFreeTag(t)) }, stripped: true, matched };
}

// ---------------------------------------------------------------------------
// Vegetarian / vegan tag guard (same pattern as the dairy-free guard): zero subrequests.
// ---------------------------------------------------------------------------

/** "vegetarian" / "vegan" in any spelling ("Vegetarian", "vegan_friendly", "lacto-vegetarian"). Not "pescatarian". */
function isVegTag(tag: unknown): boolean {
  if (typeof tag !== "string") return false;
  const t = tag.toLowerCase().replace(/[-_]/g, " ").replace(/\s+/g, " ");
  return t.includes("vegetarian") || /\bvegan\b/.test(t);
}

/**
 * Obvious meat / fish / seafood words, matched as whole words (optional plural), so "eggplant",
 * "chickpeas", "graham crackers", "coconut" or "hamburger bun" never match. Deliberately narrow:
 * no bare "meat", "steak", "mince", "goat", "stock" (coconut meat, cauliflower steak, mince pie,
 * goat's cheese, vegetable stock).
 */
const MEAT_FISH_RE = new RegExp(
  "\\b(?:" +
    [
      "chickens?", "beef", "pork", "lamb", "mutton", "veal", "venison", "rabbit", "bacon", "ham", "gammon",
      "prosciutto", "pancetta", "chorizo", "salami", "pepperoni", "sausages?", "turkey", "duck", "goose",
      "lard", "suet", "gelatine?",
      "\\w*fish", "fish(?:cakes?|fingers?)", "salmon", "tuna", "cod", "haddock", "mackerel", "sardines?", "trout", "anchov(?:y|ies)",
      "prawns?", "shrimps?", "crabs?", "lobsters?", "mussels?", "clams?", "oysters?", "squid", "octopus", "scallops?",
    ].join("|") +
    ")\\b",
  "i",
);

/** Meat-substitute words: an ingredient name with one of these is skipped ("vegan sausage", "Quorn chicken pieces"). */
const MEAT_SUBSTITUTE_RE = /\b(?:vegan|vegetarian|veggie|plant[- ]based|meat[- ]free|meatless|quorn|mock|faux|fish[- ]free)\b/i;

/** Vegetarian foods that contain a meat / fish word; removed from the name before matching. */
const VEG_HOMONYM_RE = /\b(?:beef\s*tomato(?:es)?|lamb['‘’`]?s\s*lettuce|vegetable\s*suet|oyster\s*mushrooms?|crab\s*apples?|duck\s*eggs?)\b/gi;

/** The ingredient name looks like meat / fish / seafood (substitutes and known homonyms excluded). */
export function looksLikeMeatOrFish(name: string): boolean {
  if (MEAT_SUBSTITUTE_RE.test(name)) return false;
  return MEAT_FISH_RE.test(name.replace(VEG_HOMONYM_RE, " "));
}

/**
 * Removes any "vegetarian" / "vegan" tag when an ingredient name contains an obvious meat / fish /
 * seafood word (looksLikeMeatOrFish). A missing tag is far less harmful than a wrong one.
 * Non-string names never throw (treated as ""). Other tags and the recipe are unchanged.
 */
export function stripVegTagsIfMeat<T extends { tags: string[]; ingredients: Array<{ name: unknown }> }>(
  recipe: T,
): { recipe: T; stripped: boolean; matched: string[] } {
  if (!recipe.tags.some(isVegTag)) return { recipe, stripped: false, matched: [] };
  const matched = recipe.ingredients
    .map((g) => (typeof g?.name === "string" ? g.name : ""))
    .filter((name) => name && looksLikeMeatOrFish(name));
  if (matched.length === 0) return { recipe, stripped: false, matched: [] };
  return { recipe: { ...recipe, tags: recipe.tags.filter((t) => !isVegTag(t)) }, stripped: true, matched };
}

// ---------------------------------------------------------------------------
// Title dedup — rough case-insensitive/substring comparison, per the handoff.
// ---------------------------------------------------------------------------

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
}

export interface TitleMatch {
  matchedTitle: string;
  rule: "exact" | "substring";
}

/** Finds the existing title (if any) that makes `candidate` too similar, and which rule tripped. */
export function findTitleMatch(candidate: string, existingTitles: string[]): TitleMatch | null {
  const norm = normalizeTitle(candidate);
  if (!norm) return { matchedTitle: "", rule: "exact" };
  for (const existing of existingTitles) {
    const existingNorm = normalizeTitle(existing);
    if (!existingNorm) continue;
    if (norm === existingNorm) return { matchedTitle: existing, rule: "exact" };
    if (norm.length > 8 && (existingNorm.includes(norm) || norm.includes(existingNorm))) {
      return { matchedTitle: existing, rule: "substring" };
    }
  }
  return null;
}

/** True if `candidate` is too similar to any of `existingTitles` (exact match after normalizing, or one is a substring of the other). */
export function isTooSimilarTitle(candidate: string, existingTitles: string[]): boolean {
  return findTitleMatch(candidate, existingTitles) !== null;
}

export async function fetchExistingTitles(env: DbEnv): Promise<string[]> {
  return withDb(env, async (db) => {
    const [recipeTitles, draftTitles] = await Promise.all([
      db.collection("recipes").find({}, { projection: { title: 1 } }).toArray(),
      db.collection("recipe_drafts").find({ status: "pending" }, { projection: { title: 1 } }).toArray(),
    ]);
    return [...recipeTitles, ...draftTitles].map((d) => String((d as Document).title ?? "")).filter(Boolean);
  });
}

/** G1: public recipes + pending drafts as {title, ingredientNames} for findNearDuplicateRecipe(). */
export async function fetchSimilarityCorpus(env: DbEnv, excludeDraftId?: unknown): Promise<SimilarityRecipe[]> {
  return withDb(env, async (db) => {
    const proj = { projection: { title: 1, "ingredients.name": 1 } };
    const [recipes, drafts] = await Promise.all([
      db.collection("recipes").find({ isPublic: true }, proj).toArray(),
      db.collection("recipe_drafts").find((excludeDraftId ? { status: "pending", _id: { $ne: excludeDraftId } } : { status: "pending" }) as Document, proj).toArray(),
    ]);
    return [...recipes, ...drafts].map((d) => ({
      title: String((d as Document).title ?? ""),
      ingredientNames: (((d as Document).ingredients as { name?: string }[] | undefined) ?? []).map((i) => String(i.name ?? "")),
    }));
  });
}
