/**
 * Vegetarian / vegan tag guard (same pattern as the dairy-free guard):
 *   - pure matcher (looksLikeMeatOrFish) + stripVegTagsIfMeat, incl. false-match counter-examples
 *   - every path: daily-job helper, approve (fake Db), fridge generate, fridge save payload, admin re-classify
 * No network, no DB. Run with:
 *   npx tsx apps/api/test/vegTagGuard.test.ts
 */
import type { Db } from "mongodb";
import { looksLikeMeatOrFish, stripDairyFreeTagIfDairy, stripVegTagsIfMeat } from "../src/services/recipeDraftGenerator";
import { approveRecipeDraft, approvedDraftVegTags } from "../src/services/recipeDraftApproval";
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

// --- 1. Matcher: obvious meat / fish / seafood ---
const meat = [
  "chicken breast", "Chicken thighs", "chickens", "beef mince", "pork belly", "lamb shoulder", "smoked bacon",
  "ham", "Cumberland sausages", "turkey breast", "duck legs", "fish sauce", "white fish fillets", "salmon fillet",
  "tinned tuna", "cod loin", "king prawns", "shrimp", "anchovies", "anchovy fillets", "gelatine", "gelatin leaves",
  "chorizo", "monkfish", "shellfish stock", "mussels", "squid rings", "crab meat", "lard", "beef suet",
  "fishcakes", "fishcake", "frozen fishfingers", "fish cakes",
];
for (const n of meat) eq(`meat: ${n}`, looksLikeMeatOrFish(n), true);

// --- 2. Matcher: counter-examples (must NOT match) ---
const notMeat = [
  "eggplant", "aubergine", "chickpeas", "chickpea flour", "coconut milk", "desiccated coconut", "graham crackers",
  "hamburger buns", "beef tomatoes", "beef tomato", "lamb's lettuce", "lambs lettuce", "oyster mushrooms",
  "crab apples", "duck eggs", "vegan sausages", "vegetarian bacon", "Quorn chicken pieces", "plant-based chicken",
  "meat-free mince", "mock duck", "veggie burger", "vegetable suet (vegetarian)", "vegan fish sauce", "codswallop",
  "vegetable suet", "Vegetable Suet", "lamb’s lettuce", "lamb‘s lettuce", "shamrock", "tunapple", "", "chia seeds", "vegetable stock",
];
for (const n of notMeat) eq(`not meat: ${n || "(empty)"}`, looksLikeMeatOrFish(n), false);

// --- 3. stripVegTagsIfMeat (the real 6a72d1f6 case: chicken in a "vegetarian" porridge) ---
{
  const r = stripVegTagsIfMeat({
    tags: ["breakfast", "vegetarian", "Vegan", "gluten-free"],
    ingredients: [{ name: "rolled oats" }, { name: "coconut milk" }, { name: "chia seeds" }, { name: "cooked chicken breast" }],
  });
  eq("strip: vegetarian + vegan removed", r.recipe.tags, ["breakfast", "gluten-free"]);
  eq("strip: stripped flag", r.stripped, true);
  eq("strip: matched names", r.matched, ["cooked chicken breast"]);
}
eq(
  "strip: spelling variants",
  stripVegTagsIfMeat({ tags: ["Vegetarian", "lacto_vegetarian", "vegan-friendly", "dinner"], ingredients: [{ name: "bacon" }] }).recipe.tags,
  ["dinner"],
);
eq(
  "keep: no meat ingredient",
  stripVegTagsIfMeat({ tags: ["vegetarian", "vegan"], ingredients: [{ name: "aubergine" }, { name: "chickpeas" }, { name: "coconut milk" }] }),
  { recipe: { tags: ["vegetarian", "vegan"], ingredients: [{ name: "aubergine" }, { name: "chickpeas" }, { name: "coconut milk" }] }, stripped: false, matched: [] },
);
eq(
  "keep: pescatarian is not touched",
  stripVegTagsIfMeat({ tags: ["pescatarian", "dinner"], ingredients: [{ name: "salmon" }] }).recipe.tags,
  ["pescatarian", "dinner"],
);
{
  const input = { tags: ["dinner"], ingredients: [{ name: "chicken" }] };
  const r = stripVegTagsIfMeat(input);
  eq("no veg tag: same object back, not stripped", [r.recipe === input, r.stripped], [true, false]);
}
eq(
  "non-string tags do not throw",
  stripVegTagsIfMeat({ tags: [null, 5, "vegetarian", "dinner"] as unknown as string[], ingredients: [{ name: "bacon" }] }).recipe.tags,
  [null, 5, "dinner"],
);
eq(
  "dairy guard: non-string tags / names do not throw",
  stripDairyFreeTagIfDairy({ tags: [null, 5, "dairy-free", "dinner"] as unknown as string[], ingredients: [{ name: 5 }, { name: "butter" }] as unknown as Array<{ name: string }> }).recipe.tags,
  [null, 5, "dinner"],
);
eq(
  "messy names do not throw",
  stripVegTagsIfMeat({ tags: ["vegetarian"], ingredients: [{ name: 5 }, { name: null }, { name: "Tuna" }] }).recipe.tags,
  [],
);

// --- 4. Approve path (fake Db; force + imageUrl skip AI / Pexels) ---
const DRAFT_ID = "6a72d1f6031050ec792b5a19";
const FORCE = { by: "test", note: "n", at: "2026-12-09T00:00:00.000Z" };
function fakeDb(draft: Record<string, unknown>) {
  const inserted: Record<string, unknown>[] = [];
  const db = {
    collection: (name: string) => ({
      findOne: async () => draft,
      find: () => ({ toArray: async () => [], project: () => ({ toArray: async () => [] }) }),
      insertOne: async (doc: Record<string, unknown>) => {
        if (name === "recipes") inserted.push(doc);
        return { insertedId: "x" };
      },
      updateOne: async () => ({ matchedCount: 1 }),
    }),
  } as unknown as Db;
  return { db, inserted };
}
const draft = (tags: unknown, names: string[]) => ({
  _id: DRAFT_ID,
  status: "pending",
  title: "Goldilocks Coconut-Chia Breakfast Porridge",
  description: "Quick.",
  ingredients: names.map((name) => ({ name, quantity: 100, unit: "g" })),
  steps: ["Mix.", "Cook."],
  tags,
  servings: 2,
  prepTimeMinutes: 5,
  cookTimeMinutes: 10,
  imageUrl: "https://example.com/x.jpg",
});
async function approve(d: Record<string, unknown>) {
  const { db, inserted } = fakeDb(d);
  const logs: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
  try {
    const result = await approveRecipeDraft(db, {} as never, DRAFT_ID, undefined, FORCE);
    return { result, doc: inserted[0], logs };
  } finally {
    console.log = realLog;
  }
}
{
  const r = await approve(draft(["breakfast", "vegetarian", "dairy-free"], ["oats", "chia seeds", "chicken breast"]));
  eq("approve: inserted", r.result, { insertedId: "x" });
  eq("approve: vegetarian removed, dairy-free kept", r.doc?.tags, ["breakfast", "dairy-free"]);
  eq(
    "approve: removal logged",
    r.logs.filter((l) => l.includes("vegetarian/vegan tag removed")),
    [`[uiu-api] vegetarian/vegan tag removed: ${JSON.stringify({ draftId: DRAFT_ID, matched: ["chicken breast"] })}`],
  );
}
{
  const r = await approve(draft(["vegan", "dairy-free"], ["oats", "butter", "aubergine"]));
  eq("approve: dairy guard still runs, vegan kept (no meat)", r.doc?.tags, ["vegan"]);
  eq("approve: no veg log", r.logs.filter((l) => l.includes("vegetarian/vegan tag removed")), []);
}
eq("approve pure: messy data", approvedDraftVegTags(["vegan", 3], [null, {}, { name: 7 }, { name: "Prawns" }]), { tags: [], stripped: true, matched: ["Prawns"] });
eq("approve pure: not arrays", approvedDraftVegTags("vegan", undefined), { tags: [], stripped: false, matched: [] });

// --- 5. Fridge generate + save payload ---
const realFetch = globalThis.fetch;
const env = { OPENROUTER_API_KEY: "test-key", OPENROUTER_MODEL: "test-model" };
async function generate(tags: string[], names: string[]) {
  const content = {
    title: "Fridge Rice", description: "Quick.", ingredients: names.map((name) => ({ name, quantity: 100, unit: "g" })),
    steps: ["Cook the rice.", "Stir everything in."], tags, mealType: "dinner", servings: 2, prepTimeMinutes: 5, cookTimeMinutes: 10,
  };
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  try {
    const res = await fridgeRecipeGenRouter.request(
      "/generate-from-fridge",
      { method: "POST", body: JSON.stringify({ ingredientNames: ["rice"] }), headers: { "Content-Type": "application/json" } },
      env,
    );
    return { status: res.status, json: (await res.json()) as { ok: boolean; data?: { tags: string[] } } };
  } finally {
    globalThis.fetch = realFetch;
  }
}
{
  const r = await generate(["vegetarian", "quick"], ["rice", "leftover chicken"]);
  eq("generate: 200", r.status, 200);
  eq("generate: vegetarian stripped (chicken)", r.json.data?.tags, ["quick"]);
}
{
  const r = await generate(["vegan", "quick"], ["rice", "aubergine", "chickpeas"]);
  eq("generate: vegan kept (no meat)", r.json.data?.tags, ["vegan", "quick"]);
}
const savePayload = (tags: unknown, names: string[]) => ({
  title: "Fried Rice",
  ingredients: names.map((name) => ({ name, quantity: 1, unit: "pc" })),
  steps: ["Fry it."],
  tags,
});
{
  const r = parseSaveFridgeRecipePayload(savePayload(["vegetarian", "vegan", "dinner"], ["rice", "ham"]));
  eq("save: client veg tags stripped (ham)", r.ok ? r.recipe.tags : r.message, ["dinner"]);
}
{
  const r = parseSaveFridgeRecipePayload(savePayload(["vegetarian", "dairy-free"], ["rice", "butter", "tofu"]));
  eq("save: both guards run (dairy stripped, vegetarian kept)", r.ok ? r.recipe.tags : r.message, ["vegetarian"]);
}

// --- 6. Admin re-classify ---
eq("reclassify: model vegetarian stripped (salmon)", reclassifiedDraftTags(["dinner", "vegetarian"], ["dinner"], [{ name: "Salmon" }]), ["dinner"]);
eq("reclassify: kept with no meat", reclassifiedDraftTags(["vegan"], [], [{ name: "lentils" }]), ["vegan"]);
{
  const old = ["vegan", "lunch"];
  eq("reclassify: no model tags -> old tags guarded", reclassifiedDraftTags(undefined, old, [{ name: "beef" }]), ["lunch"]);
  eq("reclassify: no change -> same old array", reclassifiedDraftTags(undefined, old, [{ name: "lentils" }]) === old, true);
}

console.log(`vegTagGuard: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
