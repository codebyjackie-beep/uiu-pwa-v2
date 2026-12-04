/**
 * Dairy-free tag guard on the non-daily paths (follow-up to the daily-job guard):
 *   1. POST /generate-from-fridge strips "dairy-free" before the review screen sees it
 *   2. /save-fridge-recipe payload parsing strips it whatever tags the client sends back
 *   3. admin re-classify (recipe_drafts backfill-tags-and-images) strips it before the write
 * No network, no DB: fetch is stubbed for the LLM call. Run with:
 *   npx tsx apps/api/test/dairyFreeGuardPaths.test.ts
 */
import { fridgeRecipeGenRouter, parseSaveFridgeRecipePayload } from "../src/routes/fridgeRecipeGen";
import { reclassifiedDraftTags } from "../src/routes/adminRecipeDrafts";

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

const realFetch = globalThis.fetch;
function stubModelReply(content: unknown) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
}

const env = { OPENROUTER_API_KEY: "test-key", OPENROUTER_MODEL: "test-model" };
const llmRecipe = (tags: string[], names: string[]) => ({
  title: "Fridge Pasta",
  description: "Quick.",
  ingredients: names.map((name) => ({ name, quantity: 100, unit: "g" })),
  steps: ["Boil the pasta.", "Toss everything together."],
  tags,
  mealType: "dinner",
  servings: 2,
  prepTimeMinutes: 5,
  cookTimeMinutes: 10,
});

async function generate(tags: string[], names: string[]) {
  stubModelReply(llmRecipe(tags, names));
  try {
    const res = await fridgeRecipeGenRouter.request(
      "/generate-from-fridge",
      { method: "POST", body: JSON.stringify({ ingredientNames: ["pasta"] }), headers: { "Content-Type": "application/json" } },
      env,
    );
    return { status: res.status, json: (await res.json()) as { ok: boolean; data?: { tags: string[] } } };
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- 1. generate-from-fridge ---
{
  const r = await generate(["dairy-free", "quick", "Dairy Free"], ["pasta", "Unsalted Butter"]);
  eq("generate: 200", r.status, 200);
  eq("generate: dairy-free tags stripped when butter is an ingredient", r.json.data?.tags, ["quick"]);
}
{
  const r = await generate(["dairy-free", "quick"], ["pasta", "olive oil"]);
  eq("generate: tag kept when no dairy ingredient", r.json.data?.tags, ["dairy-free", "quick"]);
}

// --- 2. save-fridge-recipe payload (client-supplied tags) ---
const savePayload = (tags: unknown, names: string[]) => ({
  title: "  Cheesy Toast  ",
  ingredients: names.map((name) => ({ name, quantity: 1, unit: "pc" })),
  steps: ["Toast it."],
  tags,
});
{
  const r = parseSaveFridgeRecipePayload(savePayload(["dairy-free", "snack"], ["bread", "cheddar cheese"]));
  eq("save: client dairy-free tag stripped (cheddar)", r.ok ? r.recipe.tags : r.message, ["snack"]);
  eq("save: other fields unchanged", r.ok ? [r.recipe.title, r.recipe.servings, r.recipe.ingredients.length] : null, ["Cheesy Toast", 2, 2]);
}
{
  const r = parseSaveFridgeRecipePayload(savePayload(["dairy_free", "dairy-free option"], ["bread", "milk"]));
  eq("save: spelling variants stripped", r.ok ? r.recipe.tags : r.message, []);
}
{
  const r = parseSaveFridgeRecipePayload(savePayload(["dairy-free"], ["bread", "avocado"]));
  eq("save: tag kept when no dairy ingredient", r.ok ? r.recipe.tags : r.message, ["dairy-free"]);
}
{
  const r = parseSaveFridgeRecipePayload(savePayload(["dairy-free", 7, null], ["butter"]));
  eq("save: non-string tags dropped, dairy-free stripped", r.ok ? r.recipe.tags : r.message, []);
}
eq("save: validation still rejects missing title", parseSaveFridgeRecipePayload({ ingredients: [{ name: "x" }], steps: ["a"] }), { ok: false, message: "title is required" });
eq("save: validation still rejects blank ingredient name", parseSaveFridgeRecipePayload(savePayload([], [" "])), { ok: false, message: "Every ingredient needs a non-empty name" });

// Route-level: a bad body still gets a 400 before any DB work.
{
  const res = await fridgeRecipeGenRouter.request(
    "/save-fridge-recipe",
    { method: "POST", body: JSON.stringify({ title: "" }), headers: { "Content-Type": "application/json" } },
    env,
  );
  eq("save route: 400 on bad payload", res.status, 400);
}

// --- 3. admin re-classify of recipe_drafts ---
eq("reclassify: model dairy-free tag stripped (parmesan)", reclassifiedDraftTags(["dinner", "dairy-free"], ["dinner"], [{ name: "Parmesan" }]), ["dinner"]);
eq("reclassify: tag kept with no dairy", reclassifiedDraftTags(["dairy-free"], [], [{ name: "rice" }]), ["dairy-free"]);
{
  const old = ["dairy-free", "lunch"];
  eq("reclassify: no model tags -> old tags guarded too", reclassifiedDraftTags(undefined, old, [{ name: "cream" }]), ["lunch"]);
  eq("reclassify: no model tags + no change -> same old array (summary count unchanged)", reclassifiedDraftTags(undefined, old, [{ name: "rice" }]) === old, true);
}
eq("reclassify: messy draft data does not throw", reclassifiedDraftTags(["dairy-free", 3], [], [null, { name: 5 }, { name: "Butter" }]), []);
eq("reclassify: missing ingredients keeps tags", reclassifiedDraftTags(["dairy-free"], [], undefined), ["dairy-free"]);

console.log(`dairyFreeGuardPaths: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
