/**
 * HANDOFF_fridge-ai-recipe-generator.md — "cook with what I have" fridge recipe
 * generator. No ADMIN_TOKEN, same convention as fridgeStock.ts/recipeImport.ts
 * (user-facing, single-user app). Two endpoints:
 *   POST /generate-from-fridge — pure LLM call, writes nothing to DB (§1).
 *   POST /save-fridge-recipe   — user hit Save on the review screen. Writes
 *                                 straight into `recipes` (isPublic:true,
 *                                 source:"fridge_generated") + `recipe_cost` —
 *                                 no recipe_drafts/admin-approve step, per
 *                                 Jackie's 2026-08-20 request to skip review
 *                                 for fridge-generated recipes.
 */
import { Hono } from "hono";
import type { Document } from "mongodb";
import type { ApiResponse, CanonicalIngredient, CanonicalPriceCacheEntry, Recipe, RecipeCost, RecipeCostLine, RecipeIngredient } from "@uiu/shared";
import { withDb, type DbEnv } from "../db";
import type { OpenRouterEnv } from "../services/openrouter";
import { generateRecipeFromFridge } from "../services/fridgeRecipeGen";
import { findNearDuplicateRecipe } from "@uiu/shared";
import { findSameDishLLM } from "../services/sameDish";
import { buildAliasIndex, resolve } from "../services/ingredientResolver";
import { costRecipe } from "../services/recipeCost";
import { computeRecipeNutrition } from "../services/nutritionGrams";
import { findRecipePhoto, type PexelsEnv } from "../services/pexels";
import { stripDairyFreeTagIfDairy, stripVegTagsIfMeat } from "../services/recipeDraftGenerator";

type FridgeRecipeGenEnv = DbEnv & OpenRouterEnv & PexelsEnv;

export const fridgeRecipeGenRouter = new Hono<{ Bindings: FridgeRecipeGenEnv }>();

export type GeneratedRecipe = {
  title: string;
  description: string;
  ingredients: RecipeIngredient[];
  steps: string[];
  tags: string[];
  mealType?: string;
  servings: number;
  prepTimeMinutes: number;
  cookTimeMinutes: number;
};

fridgeRecipeGenRouter.post("/generate-from-fridge", async (c) => {
  const payload = await c.req.json().catch(() => null);
  const ingredientNames = payload?.ingredientNames as unknown;
  if (!Array.isArray(ingredientNames) || ingredientNames.length === 0 || !ingredientNames.every((v) => typeof v === "string" && v.trim())) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "ingredientNames (at least 1) is required" } };
    return c.json(body, 400);
  }

  try {
    const parsed = await generateRecipeFromFridge(c.env, ingredientNames as string[]);
    if (!parsed) {
      const body: ApiResponse<never> = { ok: false, error: { code: "generate_failed", message: "Could not generate a recipe from those ingredients — try again." } };
      return c.json(body, 422);
    }
    const ingredients: RecipeIngredient[] = parsed.ingredients.map((ing) => ({ name: ing.name, quantity: ing.quantity, unit: ing.unit }));
    // Same dairy-free guard as the daily draft job, so the review screen never shows a wrong tag.
    // Plus the vegetarian/vegan guard (obvious meat / fish ingredient).
    const recipe: GeneratedRecipe = stripVegTagsIfMeat(stripDairyFreeTagIfDairy({ ...parsed, ingredients }).recipe).recipe;
    const body: ApiResponse<GeneratedRecipe> = { ok: true, data: recipe };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] generate-from-fridge error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "internal_error", message: "Failed to generate recipe from fridge" } };
    return c.json(body, 502);
  }
});

/**
 * Validates a /save-fridge-recipe body and builds the recipe to insert. Pure (no DB), exported for tests.
 * The dairy-free and vegetarian/vegan tag guards always run, whatever tags the client sent.
 */
export function parseSaveFridgeRecipePayload(p: Record<string, unknown>): { ok: true; recipe: GeneratedRecipe } | { ok: false; message: string } {
  const title = p.title;
  const ingredientsRaw = p.ingredients;
  const stepsRaw = p.steps;
  if (typeof title !== "string" || !title.trim()) {
    return { ok: false, message: "title is required" };
  }
  if (!Array.isArray(ingredientsRaw) || ingredientsRaw.length === 0) {
    return { ok: false, message: "ingredients (at least 1) is required" };
  }
  if (!Array.isArray(stepsRaw) || stepsRaw.length === 0 || !stepsRaw.every((s) => typeof s === "string" && s.trim())) {
    return { ok: false, message: "steps (at least 1 non-empty) is required" };
  }
  const ingredients: RecipeIngredient[] = [];
  for (const raw of ingredientsRaw) {
    const name = (raw as Record<string, unknown>)?.name;
    if (typeof name !== "string" || !name.trim()) {
      return { ok: false, message: "Every ingredient needs a non-empty name" };
    }
    const quantity = Number((raw as Record<string, unknown>).quantity) || 0;
    const unit = typeof (raw as Record<string, unknown>).unit === "string" ? ((raw as Record<string, unknown>).unit as string) : "";
    ingredients.push({ name, quantity, unit });
  }

  // The client sends the tags back from the review screen, so re-run the dairy-free guard here:
  // this recipe goes straight into the public library with no admin review.
  const dairyGuarded: GeneratedRecipe = stripDairyFreeTagIfDairy({
    title: title.trim(),
    description: typeof p.description === "string" ? p.description : "",
    ingredients,
    steps: (stepsRaw as string[]).map((s) => s.trim()),
    tags: Array.isArray(p.tags) ? (p.tags as unknown[]).filter((t) => typeof t === "string") as string[] : [],
    mealType: typeof p.mealType === "string" && p.mealType ? p.mealType : undefined,
    servings: Number(p.servings) || 2,
    prepTimeMinutes: Number(p.prepTimeMinutes) || 0,
    cookTimeMinutes: Number(p.cookTimeMinutes) || 0,
  }).recipe;
  // Same for "vegetarian" / "vegan" when an ingredient is obvious meat / fish.
  const recipe: GeneratedRecipe = stripVegTagsIfMeat(dairyGuarded).recipe;
  return { ok: true, recipe };
}

fridgeRecipeGenRouter.post("/save-fridge-recipe", async (c) => {
  const payload = await c.req.json().catch(() => null);
  if (!payload || typeof payload !== "object") {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "JSON body required" } };
    return c.json(body, 400);
  }
  const parsedPayload = parseSaveFridgeRecipePayload(payload as Record<string, unknown>);
  if (!parsedPayload.ok) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: parsedPayload.message } };
    return c.json(body, 400);
  }
  const recipe = parsedPayload.recipe;

  try {
    const recipeId = await withDb(c.env, async (db) => {
      const ingredientsCol = db.collection<Document>("canonical_ingredients");
      const priceCol = db.collection<Document>("canonical_price_cache");
      const allIngredientDocs = (await ingredientsCol.find({}).toArray()) as unknown as CanonicalIngredient[];
      const ingredientsMap = new Map(allIngredientDocs.map((d) => [d.canonical_name, d]));
      const allPriceDocs = (await priceCol.find({}).toArray()) as unknown as CanonicalPriceCacheEntry[];
      const priceMap = new Map(allPriceDocs.map((d) => [d.canonical_name, d]));
      const quarantinedNames = new Set(
        allIngredientDocs.filter((d) => d.quarantine === true).map((d) => d.canonical_name.toLowerCase().trim()),
      );
      const index = await buildAliasIndex(ingredientsCol);
      const resolveFn = (rawName: string) => resolve(rawName, index);

      // Nutrition has its own gram conversion (nutritionGrams.ts) — independent of price, counts ml / pc lines.
      const { nutrition } = computeRecipeNutrition(recipe.ingredients, recipe.servings, resolveFn, ingredientsMap);

      // Duplicate check (Jackie 2026-11-06): same G1 + AI same-dish check as draft approval. A duplicate is still
      // saved for this user (owner-only via clerkUserId — recipes.ts lets the owner open a non-public recipe), it
      // just isn't added to the public library. If the AI check errors, save privately too: never publish unchecked.
      const toSim = (d: Document) => ({ title: String(d.title ?? ""), ingredientNames: ((d.ingredients as { name?: string }[] | undefined) ?? []).map((i) => String(i.name ?? "")) });
      const publicSim = (await db.collection("recipes").find({ isPublic: true }, { projection: { title: 1, "ingredients.name": 1 } }).toArray()).map(toSim);
      const candidateSim = { title: recipe.title, ingredientNames: recipe.ingredients.map((i) => String(i.name ?? "")) };
      let duplicateOf: string | null = findNearDuplicateRecipe(candidateSim, publicSim)?.title ?? null;
      if (!duplicateOf) {
        try {
          duplicateOf = (await findSameDishLLM(c.env, candidateSim, publicSim))?.title ?? null;
        } catch (err) {
          console.error("[uiu-api] save-fridge-recipe same-dish check failed:", err instanceof Error ? err.message : String(err));
          duplicateOf = "(same-dish check unavailable)";
        }
      }

      // Otherwise save straight into `recipes` as a live, public recipe — Jackie's 2026-08-20 request
      // to skip the recipe_drafts/admin-approve review step for fridge-generated recipes.
      const imageUrl = await findRecipePhoto(c.env, recipe.title).catch(() => null);
      const now = new Date().toISOString();
      const recipeDoc: Omit<Recipe, "_id"> = {
        title: recipe.title,
        description: recipe.description,
        isPublic: duplicateOf === null,
        userId: null,
        ...(duplicateOf !== null ? { clerkUserId: c.get("clerkUserId"), withdrawnReason: "fridge-duplicate", duplicateOf } : {}),
        ingredients: recipe.ingredients,
        steps: recipe.steps,
        tags: recipe.tags,
        servings: recipe.servings,
        prepTimeMinutes: recipe.prepTimeMinutes,
        cookTimeMinutes: recipe.cookTimeMinutes,
        imageUrl: imageUrl ?? "",
        nutrition,
        source: "fridge_generated",
        sourcePlatform: null,
        sourceUrl: undefined,
        collectionIds: [],
        isFavorite: false,
        viewCount: 0,
        favoriteCount: 0,
        __v: 0,
        createdAt: now,
        updatedAt: now,
        mealType: recipe.mealType,
      };
      const insertResult = await db.collection("recipes").insertOne(recipeDoc as unknown as Document);

      // Same cost engine, but computed against the just-inserted recipe doc (matches the
      // approve handler's pattern) so recipe_cost.recipeId lines up and price shows immediately.
      const cost = costRecipe({ ...recipeDoc, _id: insertResult.insertedId } as unknown as Recipe, resolveFn, ingredientsMap, priceMap, quarantinedNames);
      const recipeCostDoc: Omit<RecipeCost, "_id"> = {
        recipeId: insertResult.insertedId.toString(),
        basket: cost.basket,
        currency: cost.currency,
        coveragePct: cost.coveragePct,
        adjustedCoveragePct: cost.adjustedCoveragePct,
        totalLines: cost.totalLines,
        priceableCount: cost.priceableCount,
        adjustedTotal: cost.adjustedTotal,
        adjustedPriceable: cost.adjustedPriceable,
        pantryLineCount: cost.pantryLineCount,
        junkLineCount: cost.junkLineCount,
        perServing: cost.perServing,
        lines: cost.lines as unknown as RecipeCostLine[],
        unpriceableReasons: cost.unpriceableReasons,
        computedAt: now,
        priceCacheStamp: 0,
      };
      await db.collection("recipe_cost").insertOne({ ...recipeCostDoc, recipeId: insertResult.insertedId } as unknown as Document);

      return insertResult.insertedId.toString();
    });

    const body: ApiResponse<{ recipeId: string }> = { ok: true, data: { recipeId } };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] save-fridge-recipe error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "internal_error", message: "Failed to save recipe" } };
    return c.json(body, 502);
  }
});
