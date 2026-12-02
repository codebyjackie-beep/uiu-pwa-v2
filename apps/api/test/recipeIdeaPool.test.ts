/**
 * Pure tests for the daily recipe draft idea pool (rotation coverage, gap rotation, Spoonacular
 * paging, diet mapping). No network, no DB. Run with:
 *   npx tsx apps/api/test/recipeIdeaPool.test.ts
 */
import type { GapMatrixCell } from "@uiu/shared";
import { advanceRotation, buildIdeaSpecs, stripDairyFreeTagIfDairy, ROTATION_CUISINES, ROTATION_DIETS, type DraftStateDoc, type RotationIdeaSpec } from "../src/services/recipeDraftGenerator";
import { dayNumber, ideaOffset, onEmptyIdeaPage, IDEA_PAGE_SIZE, IDEA_START_PAGES } from "../src/jobs/dailyRecipeDraftOutcome";
import { ALLERGEN_KEYWORDS, DIETARY_FILTERS } from "../src/services/mealPlanGenerator";
import { toSpoonacularDiet, toSpoonacularIntolerances } from "../src/services/spoonacular";

let failures = 0;
let passes = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    failures++;
    console.error(`FAIL ${name}\n  expected ${JSON.stringify(expected)}\n  got      ${JSON.stringify(actual)}`);
  } else {
    passes++;
  }
}

const cell = (slot: string, dietary: string, count: number) => ({ slot, dietary, count }) as unknown as GapMatrixCell;
const targets5 = [cell("breakfast", "vegan", 0), cell("lunch", "keto", 0), cell("dinner", "paleo", 0), cell("snack", "quick", 0), cell("breakfast", "budget", 0)];

// --- Rotation coverage: simulate the live quota (3 specs/day) from several start states. ---
const totalPairs = ROTATION_CUISINES.length * ROTATION_DIETS.length;
for (const start of [{ c: -1, d: -1 }, { c: 7, d: 2 }, { c: 14, d: 9 }, { c: 3, d: 3 }]) {
  let state: DraftStateDoc = { lastCuisineIndex: start.c, lastDietIndex: start.d, gapTargetHistory: [] };
  const seen = new Set<string>();
  let prevDayPairs = new Set<string>();
  let consecutiveRepeats = 0;
  let undefinedValues = 0;
  for (let day = 0; day < totalPairs + 10; day++) {
    const { specs, nextState } = buildIdeaSpecs(targets5, state, 3, day);
    const rot = specs.filter((s): s is RotationIdeaSpec => s.kind === "rotation");
    const pairs = new Set<string>();
    for (const s of rot) {
      if (s.cuisine === undefined || s.diet === undefined) undefinedValues++;
      const key = `${s.cuisine}|${s.diet}`;
      if (prevDayPairs.has(key)) consecutiveRepeats++;
      pairs.add(key);
      seen.add(key);
    }
    prevDayPairs = pairs;
    state = nextState;
  }
  eq(`all ${totalPairs} cuisine×diet pairs reached from (${start.c},${start.d})`, seen.size, totalPairs);
  eq(`no rotation pair repeats on consecutive days from (${start.c},${start.d})`, consecutiveRepeats, 0);
  eq(`no undefined cuisine/diet from (${start.c},${start.d})`, undefinedValues, 0);
}

// Old behaviour (both +1 per day) only reached 30 of 150 pairs on the 15×10 lists — guard against regressing to lockstep.
{
  let c = -1;
  let d = -1;
  const lockstep = new Set<string>();
  for (let day = 0; day < 300; day++) {
    c = (c + 1) % 15;
    d = (d + 1) % 10;
    lockstep.add(`${c}|${d}`);
  }
  eq("old lockstep rotation: only 30 pairs (documents the bug)", lockstep.size, 30);
}

// --- Persisted pointer: cuisine always +1 per call (independent of rotationCount); diet moves only on cuisine wrap. ---
{
  const r20 = buildIdeaSpecs(targets5, { lastCuisineIndex: 4, lastDietIndex: 6, gapTargetHistory: [] }, 20, 0);
  eq("20 specs: 5 gap + 15 rotation", [r20.specs.filter((s) => s.kind === "gap").length, r20.specs.length], [5, 20]);
  eq("cuisine +1 regardless of rotationCount", r20.nextState.lastCuisineIndex, 5);
  eq("diet unchanged when cuisine does not wrap", r20.nextState.lastDietIndex, 6);
  const last = ROTATION_CUISINES.length - 1;
  eq("cuisine wrap moves diet +1", advanceRotation(last, 6), { cuisineIndex: 0, dietIndex: 7 });
  eq("diet wraps too", advanceRotation(last, ROTATION_DIETS.length - 1), { cuisineIndex: 0, dietIndex: 0 });
  eq("fresh state starts at 0,0", advanceRotation(-1, -1), { cuisineIndex: 0, dietIndex: 0 });
  eq("out-of-range persisted values are normalised", advanceRotation(99, 42, 20, 10), { cuisineIndex: 0, dietIndex: 3 });
  const rot = r20.specs.filter((s): s is RotationIdeaSpec => s.kind === "rotation");
  eq("15 in-call rotation specs are all different pairs", new Set(rot.map((s) => `${s.cuisine}|${s.diet}`)).size, 15);
}

// --- Gap spec rotation: quota 1 must not pick the same cell every day. ---
{
  const state: DraftStateDoc = { lastCuisineIndex: -1, lastDietIndex: -1, gapTargetHistory: [] };
  const picks = [0, 1, 2, 3, 4, 5].map((day) => {
    const { specs, draftedTargets } = buildIdeaSpecs(targets5, state, 3, day);
    const gap = specs.filter((s) => s.kind === "gap");
    eq(`day ${day}: draftedTargets match the gap spec`, draftedTargets.map((t) => `${t.slot}|${t.dietary}`), gap.map((s) => (s.kind === "gap" ? `${s.slot}|${s.dietary}` : "")));
    return gap.map((s) => (s.kind === "gap" ? `${s.slot}|${s.dietary}` : ""))[0];
  });
  eq("quota 1: 5 consecutive days pick 5 different gap cells", new Set(picks.slice(0, 5)).size, 5);
  eq("quota 1: cycles back after the priority list length", picks[5], picks[0]);
  eq("day 0 keeps the old front slice", picks[0], "breakfast|vegan");
  eq("empty priority list: no gap specs", buildIdeaSpecs([], state, 3, 7).specs.filter((s) => s.kind === "gap").length, 0);
}

// --- Spoonacular offset paging. ---
{
  eq("dayNumber epoch", dayNumber("1970-01-01"), 0);
  eq("dayNumber is +1 per day", dayNumber("2026-12-03") - dayNumber("2026-12-02"), 1);
  eq("dayNumber bad input -> 0", dayNumber("nope"), 0);
  const sameDay = [0, 1, 2].map((attempt) => ideaOffset({ day: 10, specIndex: 0, attempt, emptyAtAttempt: null }));
  eq("same day: attempts read different pages", new Set(sameDay).size, 3);
  const starts = [0, 1, 2, 3].map((day) => ideaOffset({ day, specIndex: 0, attempt: 0, emptyAtAttempt: null }));
  eq("start offset moves with the day", starts, [0, 1, 2, 3].map((p) => p * IDEA_PAGE_SIZE));
  eq("start pages cycle", ideaOffset({ day: IDEA_START_PAGES, specIndex: 0, attempt: 0, emptyAtAttempt: null }), 0);
  eq("spec index shifts the start page", ideaOffset({ day: 0, specIndex: 1, attempt: 0, emptyAtAttempt: null }), IDEA_PAGE_SIZE);
  eq("start page 2, empty on attempt 0: attempt 1 uses offset 0", ideaOffset({ day: 2, specIndex: 0, attempt: 1, emptyAtAttempt: 0 }), 0);
  eq("start page 2, empty on attempt 0: attempt 2 uses offset 5", ideaOffset({ day: 2, specIndex: 0, attempt: 2, emptyAtAttempt: 0 }), IDEA_PAGE_SIZE);
  eq("start page 2, empty on attempt 1: attempt 2 uses offset 0", ideaOffset({ day: 2, specIndex: 0, attempt: 2, emptyAtAttempt: 1 }), 0);
  // Rex #79: start page 0, attempt 0 had results (all deduped), attempt 1 empty -> must NOT re-read offset 0.
  eq("start page 0, empty on attempt 1: attempt 2 stops (null)", ideaOffset({ day: 0, specIndex: 0, attempt: 2, emptyAtAttempt: 1 }), null);
  eq("start page 0, empty on attempt 0: attempt 1 stops (null)", ideaOffset({ day: 0, specIndex: 0, attempt: 1, emptyAtAttempt: 0 }), null);
  eq("start page 1, empty on attempt 0: attempt 1 offset 0, attempt 2 stops", [1, 2].map((a) => ideaOffset({ day: 1, specIndex: 0, attempt: a, emptyAtAttempt: 0 })), [0, null]);
  // Exhaustive: a fallback never re-reads a page already fetched (start..empty-1) or a known-empty page (>= empty).
  let rereads = 0;
  for (let day = 0; day < IDEA_START_PAGES; day++) {
    for (let empty = 0; empty < 3; empty++) {
      const fetched = new Set<number>();
      for (let a = 0; a <= empty; a++) fetched.add(ideaOffset({ day, specIndex: 0, attempt: a, emptyAtAttempt: null })!);
      for (let a = empty + 1; a < 3; a++) {
        const o = ideaOffset({ day, specIndex: 0, attempt: a, emptyAtAttempt: empty });
        if (o === null) break;
        if (fetched.has(o) || o >= ideaOffset({ day, specIndex: 0, attempt: empty, emptyAtAttempt: null })!) rereads++;
        fetched.add(o);
      }
    }
  }
  eq("fallback never re-reads a fetched or known-empty page", rereads, 0);
  let maxOffset = 0;
  for (let day = 0; day < 50; day++) for (let s = 0; s < 10; s++) for (let a = 0; a < 3; a++) maxOffset = Math.max(maxOffset, ideaOffset({ day, specIndex: s, attempt: a, emptyAtAttempt: null }) ?? 0);
  eq("offset stays small (<= 25) and inside Spoonacular's 0..900", maxOffset, (IDEA_START_PAGES - 1 + 2) * IDEA_PAGE_SIZE);
}

// --- Diet mapping: only documented Spoonacular diets reach the `diet` param. ---
{
  eq("keto -> ketogenic", toSpoonacularDiet("keto"), "ketogenic");
  eq("pescatarian -> pescetarian", toSpoonacularDiet("pescatarian"), "pescetarian");
  eq("gluten-free -> gluten free", toSpoonacularDiet("gluten-free"), "gluten free");
  eq("vegan kept", toSpoonacularDiet("vegan"), "vegan");
  eq("undefined in, undefined out", toSpoonacularDiet(undefined), undefined);
  for (const bad of ["dairy free", "dairy-free", "high protein", "high-protein", "balanced", "low fat", "budget", "quick"]) {
    eq(`${bad} -> no diet filter`, toSpoonacularDiet(bad), undefined);
  }
  eq("dairy free -> intolerances=dairy", toSpoonacularIntolerances("dairy free"), "dairy");
  eq("dairy-free (gap key) -> intolerances=dairy", toSpoonacularIntolerances("dairy-free"), "dairy");
  eq("vegan -> no intolerances", toSpoonacularIntolerances("vegan"), undefined);
  eq("undefined -> no intolerances", toSpoonacularIntolerances(undefined), undefined);
  const documented = new Set(["gluten free", "ketogenic", "vegetarian", "lacto-vegetarian", "ovo-vegetarian", "vegan", "pescetarian", "paleo", "primal", "low fodmap", "whole30"]);
  const leaked = ROTATION_DIETS.map(toSpoonacularDiet).filter((d) => d !== undefined && !documented.has(d));
  eq("no rotation diet maps to an undocumented value", leaked, []);
}

// --- Dairy-free tag guard (food safety, zero subrequests). ---
{
  const r = (tags: string[], names: string[]) => ({ title: "T", tags, ingredients: names.map((name) => ({ name, quantity: 1, unit: "g" })) });
  const butter = stripDairyFreeTagIfDairy(r(["dinner", "dairy-free", "vegan"], ["flour", "Unsalted Butter"]));
  eq("butter: dairy-free tag removed, other tags kept", butter.recipe.tags, ["dinner", "vegan"]);
  eq("butter: stripped + matched", [butter.stripped, butter.matched], [true, ["Unsalted Butter"]]);
  eq("'Dairy Free' / 'dairy_free' spellings removed too", stripDairyFreeTagIfDairy(r(["Dairy Free", "dairy_free", "lunch"], ["cheddar cheese"])).recipe.tags, ["lunch"]);
  eq("no dairy ingredient: tag kept", stripDairyFreeTagIfDairy(r(["dairy-free"], ["rice", "olive oil"])).recipe.tags, ["dairy-free"]);
  eq("coconut milk: tag removed (false strip is OK)", stripDairyFreeTagIfDairy(r(["dairy-free"], ["coconut milk"])).stripped, true);
  eq("no dairy-free tag: unchanged", stripDairyFreeTagIfDairy(r(["dinner"], ["butter"])).stripped, false);
  const input = r(["dairy-free"], ["cream"]);
  stripDairyFreeTagIfDairy(input);
  eq("input recipe not mutated", input.tags, ["dairy-free"]);

  // Named dairy products with no generic word (cheese/cream/milk/butter) still strip the tag.
  const named = [
    "feta", "halloumi", "ghee", "mascarpone", "crème fraîche", "creme fraiche", "Cheddar", "gruyère", "gruyere", "brie",
    "stilton", "pecorino", "burrata", "quark", "kefir", "skyr", "labneh", "whey protein", "custard", "sodium caseinate",
    "gouda", "emmental", "gorgonzola", "camembert", "provolone", "buttermilk", "manchego", "queso fresco", "tzatziki",
    "béchamel sauce", "raita", "lactose-free milk",
  ];
  eq("every named dairy ingredient strips the tag", named.filter((n) => !stripDairyFreeTagIfDairy(r(["dairy-free"], [n])).stripped), []);
  eq("named dairy products are also milk allergens (Meal Planner filter)", named.filter((n) => !ALLERGEN_KEYWORDS.milk.some((k) => n.toLowerCase().includes(k))), []);
  eq("common dairy-free ingredients don't match", ["olive oil", "chickpeas", "rice", "tofu", "edamame", "tomato", "oat drink", "classic stock", "cremini mushrooms"].filter((n) => stripDairyFreeTagIfDairy(r(["dairy-free"], [n])).stripped), []);

  // Tag rule = the dairy-free filter's `includes` rule, so every tag the filter accepts is stripped.
  const variantTags = ["dairy-free option", "Dairy Free (optional)", "dairy free friendly", "dairy-free", "DAIRY-FREE", "dairy_free"];
  const filterAccepts = variantTags.filter((t) => t !== "dairy_free").map((t) => DIETARY_FILTERS["dairy-free"]!({ tags: [t.toLowerCase()] } as never));
  eq("filter accepts the variant tags (sanity)", filterAccepts.every(Boolean), true);
  const stripped = stripDairyFreeTagIfDairy(r([...variantTags, "dinner"], ["parmesan"]));
  eq("all dairy-free tag variants removed", stripped.recipe.tags, ["dinner"]);
  const after = stripDairyFreeTagIfDairy(r(["dairy-free option", "lunch"], ["feta"])).recipe;
  eq("after strip, the dairy-free filter rejects the recipe", DIETARY_FILTERS["dairy-free"]!({ tags: after.tags } as never), false);
  eq("tags without 'dairy free' are kept", stripDairyFreeTagIfDairy(r(["dairy", "free-from", "vegan"], ["butter"])).recipe.tags, ["dairy", "free-from", "vegan"]);
}

// --- Empty fallback page ends the spec (no more calls). ---
{
  eq("first empty page: record attempt, keep going", onEmptyIdeaPage(null, 0), { emptyAtAttempt: 0, stop: false });
  eq("first empty page on attempt 1", onEmptyIdeaPage(null, 1), { emptyAtAttempt: 1, stop: false });
  eq("empty fallback page: stop, keep first empty attempt", onEmptyIdeaPage(0, 1), { emptyAtAttempt: 0, stop: true });
  // Simulate the loop for start page 2/3 with every page empty: only start page + page 0 are fetched.
  for (const day of [2, 3]) {
    const fetched: number[] = [];
    let empty: number | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const o = ideaOffset({ day, specIndex: 0, attempt, emptyAtAttempt: empty });
      if (o === null) break;
      fetched.push(o);
      const res = onEmptyIdeaPage(empty, attempt); // every page empty
      empty = res.emptyAtAttempt;
      if (res.stop) break;
    }
    eq(`start page ${day}, all empty: fetch start page then page 0 only`, fetched, [day * IDEA_PAGE_SIZE, 0]);
  }
}

// --- Cuisines: only Spoonacular-documented values, no duplicates. ---
{
  const documented = new Set(["african", "asian", "american", "british", "cajun", "caribbean", "chinese", "eastern european", "european", "french", "german", "greek", "indian", "irish", "italian", "japanese", "jewish", "korean", "latin american", "mediterranean", "mexican", "middle eastern", "nordic", "southern", "spanish", "thai", "vietnamese"]);
  eq("all rotation cuisines are documented", ROTATION_CUISINES.filter((c) => !documented.has(c)), []);
  eq("no duplicate cuisines", new Set(ROTATION_CUISINES).size, ROTATION_CUISINES.length);
  eq("first 15 cuisines unchanged (persisted indices stay valid)", ROTATION_CUISINES.slice(0, 15), [
    "italian", "mexican", "chinese", "japanese", "indian", "french", "thai",
    "mediterranean", "american", "korean", "spanish", "vietnamese", "greek",
    "british", "middle eastern",
  ]);
}

console.log(`recipeIdeaPool: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
