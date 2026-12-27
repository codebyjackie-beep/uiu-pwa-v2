/**
 * Admin API for editing already-live `recipes` (as opposed to recipe_drafts).
 * X-Admin-Token protected, same convention as adminRecipeDrafts.ts.
 *
 * Deliberately separate from the drafts approve flow: that flow does `recipes.insertOne(...)`,
 * assigning a NEW _id, which would break existing meal_plans/recipe_cost recipeId references
 * for any of the 200 live recipes routed through it. This router only ever does `updateOne`
 * against an existing _id — the _id itself is never read from the request body or changed.
 */
import { Hono } from "hono";
import type { Document, ObjectId as ObjectIdType } from "mongodb";
import { ingredientTextGuard, type ApiResponse, type Recipe } from "@uiu/shared";
import { withDb, getMongoModule, type DbEnv } from "../db";
import { findRecipePhoto, type PexelsEnv } from "../services/pexels";
import { requireAdmin } from "../adminAuth";
import { parseStepsPatch } from "../services/recipeSteps";
import { stripDairyFreeTagIfDairy, stripVegTagsIfMeat } from "../services/recipeDraftGenerator";

export const adminRecipesRouter = new Hono<{ Bindings: DbEnv & { ADMIN_TOKEN: string } & PexelsEnv }>();

// Every route in this router is admin-only (adminAuth.ts).
adminRecipesRouter.use("*", requireAdmin);

/** Same field set the recipe-drafts edit form exposes, minus fields that don't apply to a
 * live recipe (status/createdAt/sourceInspiration/gapTarget/costPreview are draft-only). */
const EDITABLE_FIELDS = ["title", "description", "ingredients", "steps", "tags", "servings", "prepTimeMinutes", "cookTimeMinutes", "imageUrl"] as const;
type EditableField = (typeof EDITABLE_FIELDS)[number];
type RecipePatch = Partial<Pick<Recipe, EditableField>>;

function toRecipe(doc: Document): Recipe {
  return {
    ...(doc as unknown as Recipe),
    _id: (doc._id as ObjectIdType).toString(),
    userId: doc.userId ? (doc.userId as ObjectIdType).toString() : null,
    collectionIds: Array.isArray(doc.collectionIds) ? doc.collectionIds.map((id: ObjectIdType) => id.toString()) : [],
  };
}

/** List, for the admin/recipes picker page. Deliberately minimal — title/tags/id only,
 * same underlying collection the public /api/recipes list reads. */
adminRecipesRouter.get("/", async (c) => {
  try {
    const docs = await withDb(c.env, (db) =>
      db.collection("recipes").find({}, { projection: { title: 1, tags: 1, createdAt: 1, imageUrl: 1 } }).sort({ title: 1 }).toArray(),
    );
    const body: ApiResponse<Array<{ _id: string; title: string; tags: string[]; createdAt?: string; imageUrl?: string }>> = {
      ok: true,
      data: docs.map((d) => ({
        _id: (d._id as ObjectIdType).toString(),
        title: d.title as string,
        tags: (d.tags as string[]) ?? [],
        createdAt: d.createdAt as string | undefined,
        imageUrl: d.imageUrl as string | undefined,
      })),
    };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] admin-recipes list error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "db_error", message: "Failed to fetch recipes" } };
    return c.json(body, 502);
  }
});

adminRecipesRouter.get("/:id", async (c) => {
  const { ObjectId } = await getMongoModule();
  const id = c.req.param("id");
  if (!ObjectId.isValid(id)) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "Invalid recipe id" } };
    return c.json(body, 400);
  }
  try {
    const doc = await withDb(c.env, (db) => db.collection("recipes").findOne({ _id: new ObjectId(id) }));
    if (!doc) {
      const body: ApiResponse<never> = { ok: false, error: { code: "not_found", message: "Recipe not found" } };
      return c.json(body, 404);
    }
    const body: ApiResponse<Recipe> = { ok: true, data: toRecipe(doc) };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] admin-recipes get error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "db_error", message: "Failed to fetch recipe" } };
    return c.json(body, 502);
  }
});

function ingredientNames(list: unknown): { name: string }[] {
  return (Array.isArray(list) ? list : []).map((g) => ({ name: String((g as { name?: unknown } | null)?.name ?? "") }));
}

/** Order-insensitive fingerprint, so re-sending the stored values doesn't count as a change. */
function sameValues(a: unknown[], b: unknown[]): boolean {
  return JSON.stringify(a.map(String).sort()) === JSON.stringify(b.map(String).sort());
}

/**
 * Food-safety guard for an edit to a live recipe: checks the merged result (stored recipe + patch) and
 * returns the tags to store when a "dairy-free" / "vegetarian" / "vegan" tag has to be removed, else null.
 * The admin form re-sends tags and ingredients on every save, so the check only runs when the tags or
 * the ingredient names actually differ from what is stored. Exported for tests.
 */
export function guardedPatchTags(
  patch: { tags?: unknown; ingredients?: unknown },
  existing: Record<string, unknown>,
): string[] | null {
  const tags = "tags" in patch ? patch.tags : existing.tags;
  if (!Array.isArray(tags)) return null;
  const names = ingredientNames("ingredients" in patch ? patch.ingredients : existing.ingredients);
  const tagsChanged = !sameValues(tags, Array.isArray(existing.tags) ? existing.tags : []);
  const namesChanged = !sameValues(
    names.map((n) => n.name),
    ingredientNames(existing.ingredients).map((n) => n.name),
  );
  if (!tagsChanged && !namesChanged) return null;
  const dairyGuarded = stripDairyFreeTagIfDairy({ tags: tags as string[], ingredients: names }).recipe;
  const guarded = stripVegTagsIfMeat(dairyGuarded).recipe.tags;
  return guarded.length === tags.length ? null : guarded;
}

/** Edit a live recipe's content in place. Always `updateOne` against the existing _id —
 * never insertOne, never touches _id — so meal_plans/recipe_cost recipeId references stay valid. */
adminRecipesRouter.patch("/:id", async (c) => {
  const { ObjectId } = await getMongoModule();
  const id = c.req.param("id");
  if (!ObjectId.isValid(id)) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "Invalid recipe id" } };
    return c.json(body, 400);
  }

  const payload = await c.req.json().catch(() => null);
  if (!payload || typeof payload !== "object") {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "JSON body required" } };
    return c.json(body, 400);
  }

  const patch: RecipePatch = {};
  for (const field of EDITABLE_FIELDS) {
    if (field in (payload as Record<string, unknown>)) {
      (patch as Record<string, unknown>)[field] = (payload as Record<string, unknown>)[field];
    }
  }
  if (Object.keys(patch).length === 0) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: `No editable fields in body — allowed: ${EDITABLE_FIELDS.join(", ")}` } };
    return c.json(body, 400);
  }

  // Steps must stay a non-empty string[]: normalize objects → text, and refuse (400) a value that would
  // leave no steps instead of silently writing [] (checked before any DB connection is opened).
  if ("steps" in patch) {
    const parsedSteps = parseStepsPatch((patch as Record<string, unknown>).steps);
    if (!parsedSteps.ok) {
      const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: parsedSteps.message } };
      return c.json(body, 400);
    }
    patch.steps = parsedSteps.steps;
  }

  // HANDOFF_recipe-import-french-label-bug-execute.md decision 2: an edit that leaves a
  // recipe's ingredient list looking like an unparsed label blob (>=3 consecutive
  // quantity=0/unit='' lines) gets flagged needs_review — doesn't block the edit (this is
  // an admin editing an already-live recipe deliberately), just surfaces it for follow-up.
  const guardFlag = patch.ingredients ? ingredientTextGuard(patch.ingredients) : null;

  try {
    const result = await withDb(c.env, async (db) => {
      const existing = await db.collection("recipes").findOne({ _id: new ObjectId(id) });
      if (!existing) return { notFound: true as const };

      const safeTags = guardedPatchTags(patch, existing);
      if (safeTags) console.log("[uiu-api] admin-recipes patch removed unsafe diet tag:", id);

      await db.collection("recipes").updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            ...(patch as unknown as Document),
            ...(safeTags ? { tags: safeTags } : {}),
            ...(guardFlag?.suspicious ? { needs_review: true } : {}),
            updatedAt: new Date().toISOString(),
          },
        },
      );
      const updated = await db.collection("recipes").findOne({ _id: new ObjectId(id) });
      return { doc: updated! };
    });

    if ("notFound" in result) {
      const body: ApiResponse<never> = { ok: false, error: { code: "not_found", message: "Recipe not found" } };
      return c.json(body, 404);
    }
    const body: ApiResponse<Recipe> = { ok: true, data: toRecipe(result.doc) };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] admin-recipes patch error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "db_error", message: "Failed to update recipe" } };
    return c.json(body, 502);
  }
});

interface BackfillOutcome {
  id: string;
  title: string;
  outcome: "found" | "not_found" | "skipped";
  imageUrl?: string;
}

interface BackfillSummary {
  dryRun: boolean;
  totalMissing: number;
  found: number;
  notFound: number;
  skipped: number;
  results: BackfillOutcome[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** HANDOFF_recipe-image-backfill.md §2 — one-off backfill for approved recipes with no
 * imageUrl (mostly pre-dating aa594e5, the Pexels launch commit). Same dry-run/write
 * convention as /api/admin/recompute-costs. No retry-with-different-keyword on a miss (V1). */
adminRecipesRouter.post("/backfill-images", async (c) => {
  const write = c.req.query("write") === "true";
  const skipIds = new Set(
    (c.req.query("skipIds") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const { ObjectId } = await getMongoModule();

  try {
    const missing = await withDb(c.env, (db) =>
      db
        .collection("recipes")
        .find({ $or: [{ imageUrl: "" }, { imageUrl: { $exists: false } }, { imageUrl: null }] })
        .project({ title: 1 })
        .toArray(),
    );

    const results: BackfillOutcome[] = [];
    for (const doc of missing) {
      const id = (doc._id as ObjectIdType).toString();
      const title = doc.title as string;

      // Caller-vetted rejection (e.g. a Pexels match confirmed unrelated to the dish) —
      // never write imageUrl for this id, regardless of what the search returns.
      if (skipIds.has(id)) {
        results.push({ id, title, outcome: "skipped" });
        continue;
      }

      const imageUrl = await findRecipePhoto(c.env, title);
      if (imageUrl) {
        results.push({ id, title, outcome: "found", imageUrl });
        if (write) {
          await withDb(c.env, (db) =>
            db.collection("recipes").updateOne({ _id: new ObjectId(id) }, { $set: { imageUrl, updatedAt: new Date().toISOString() } }),
          );
        }
      } else {
        results.push({ id, title, outcome: "not_found" });
      }
      // Pexels free tier rate limit — same lesson as the daily-recipe-draft cron's
      // "Too many subrequests" incident, stay well under it with a small delay.
      await sleep(250);
    }

    const summary: BackfillSummary = {
      dryRun: !write,
      totalMissing: missing.length,
      found: results.filter((r) => r.outcome === "found").length,
      notFound: results.filter((r) => r.outcome === "not_found").length,
      skipped: results.filter((r) => r.outcome === "skipped").length,
      results,
    };
    const body: ApiResponse<BackfillSummary> = { ok: true, data: summary };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] admin-recipes backfill-images error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "db_error", message: "Failed to backfill recipe images" } };
    return c.json(body, 502);
  }
});
