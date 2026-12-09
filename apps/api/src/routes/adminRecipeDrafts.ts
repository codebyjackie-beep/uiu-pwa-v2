/**
 * Admin API for recipe_drafts review (HANDOFF_daily-recipe-draft-agent.md Part C).
 * X-Admin-Token protected, same convention as /api/admin/recompute-costs.
 */
import { Hono } from "hono";
import type { Document, ObjectId as ObjectIdType } from "mongodb";
import { type ApiResponse, type CanonicalIngredient, type CanonicalPriceCacheEntry, type Recipe, type RecipeCostLine, type RecipeDraft, type RecipeDraftStatus } from "@uiu/shared";
import { withDb, getMongoModule, type DbEnv } from "../db";
import { dailyRecipeDraft, type DailyRecipeDraftEnv, type DailyRecipeDraftSummary } from "../jobs/dailyRecipeDraft";
import { findRecipePhoto, usedPexelsIds, type PexelsEnv } from "../services/pexels";
import { buildAliasIndex, resolve } from "../services/ingredientResolver";
import { costRecipe } from "../services/recipeCost";
import { approveRecipeDraft, rejectRecipeDraft } from "../services/recipeDraftApproval";
import { requireAdmin } from "../adminAuth";
import { forceApproveRecipeDraft, parseBy, parseNote, reopenRecipeDraft } from "../services/recipeDraftOverride";
import { APPLY_CHUNK_MAX, applyTriageChunk, isValidBatchId, newBatchId, planTriage, rollbackTriageBatch } from "../services/recipeDraftTriage";
import { parseStepsPatch } from "../services/recipeSteps";
import { buildTagClassifyPrompt } from "../services/recipeTagClassifyPrompt";
import { stripDairyFreeTagIfDairy, stripVegTagsIfMeat } from "../services/recipeDraftGenerator";

export const adminRecipeDraftsRouter = new Hono<{ Bindings: DailyRecipeDraftEnv & PexelsEnv & { ADMIN_TOKEN: string } }>();

// Every route in this router is admin-only (adminAuth.ts).
adminRecipeDraftsRouter.use("*", requireAdmin);

const VALID_STATUSES: RecipeDraftStatus[] = ["pending", "approved", "rejected"];

/** Editable fields only — status/createdAt/sourceInspiration/gapTarget/costPreview are internal
 * generation-time records and stay off-limits (HANDOFF_recipe-drafts-admin-ui.md). */
const EDITABLE_FIELDS = ["title", "description", "ingredients", "steps", "tags", "servings", "prepTimeMinutes", "cookTimeMinutes"] as const;
type EditableField = (typeof EDITABLE_FIELDS)[number];
type RecipeDraftPatch = Partial<Pick<RecipeDraft, EditableField>>;

function toRecipeDraft(doc: Document): RecipeDraft {
  return { ...(doc as unknown as RecipeDraft), _id: (doc._id as ObjectIdType).toString() };
}

/** `?status=` optional, defaults to "pending" (backward-compatible with the pre-existing behaviour). Pass "all" for every status. */
adminRecipeDraftsRouter.get("/", async (c) => {
  const statusParam = c.req.query("status") ?? "pending";
  if (statusParam !== "all" && !VALID_STATUSES.includes(statusParam as RecipeDraftStatus)) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: `status must be one of: all, ${VALID_STATUSES.join(", ")}` } };
    return c.json(body, 400);
  }
  const filter = statusParam === "all" ? {} : { status: statusParam };
  try {
    const docs = await withDb(c.env, (db) => db.collection("recipe_drafts").find(filter).sort({ createdAt: -1 }).toArray());
    const body: ApiResponse<RecipeDraft[]> = { ok: true, data: docs.map(toRecipeDraft) };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] recipe-drafts list error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "db_error", message: "Failed to fetch recipe_drafts" } };
    return c.json(body, 502);
  }
});

/** Edit a still-pending draft's content. Rejects (404/409) once the draft has been approved/rejected — those are final. */
adminRecipeDraftsRouter.patch("/:id", async (c) => {
  const { ObjectId } = await getMongoModule();
  const id = c.req.param("id");
  if (!ObjectId.isValid(id)) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "Invalid draft id" } };
    return c.json(body, 400);
  }

  const payload = await c.req.json().catch(() => null);
  if (!payload || typeof payload !== "object") {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "JSON body required" } };
    return c.json(body, 400);
  }

  const patch: RecipeDraftPatch = {};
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

  try {
    const result = await withDb(c.env, async (db) => {
      const existing = await db.collection("recipe_drafts").findOne({ _id: new ObjectId(id) });
      if (!existing) return { notFound: true as const };
      if (existing.status !== "pending") return { alreadyDecided: true as const };

      await db.collection("recipe_drafts").updateOne({ _id: new ObjectId(id) }, { $set: patch as unknown as Document });
      const updated = await db.collection("recipe_drafts").findOne({ _id: new ObjectId(id) });
      return { doc: updated! };
    });

    if ("notFound" in result) {
      const body: ApiResponse<never> = { ok: false, error: { code: "not_found", message: "Draft not found" } };
      return c.json(body, 404);
    }
    if ("alreadyDecided" in result) {
      const body: ApiResponse<never> = { ok: false, error: { code: "conflict", message: "Draft is not pending" } };
      return c.json(body, 409);
    }
    const body: ApiResponse<RecipeDraft> = { ok: true, data: toRecipeDraft(result.doc) };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] recipe-drafts patch error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "db_error", message: "Failed to update draft" } };
    return c.json(body, 502);
  }
});

/** Manual trigger — mirrors /api/admin/recompute-costs: dry-run by default, ?write=true to actually insert/advance rotation state. */
/**
 * HANDOFF_recipe-drafts-admin-gram-display.md — read-only, on-the-fly cost
 * line breakdown for a single draft. `costPreview` on the draft doc only
 * stores aggregate totals (basket/perServing/adjustedCoveragePct), not the
 * per-line normValue/normUnit the review screen needs, and drafts are never
 * persisted into `recipe_cost` (that collection is for approved recipes
 * only). Recomputing costRecipe() for one draft is cheap (buildAliasIndex
 * over ~735 canonical_ingredients docs, no recipes-collection scan) —
 * nothing is written back to `recipe_drafts` or any other collection.
 */
adminRecipeDraftsRouter.get("/:id/cost-lines", async (c) => {
  const { ObjectId } = await getMongoModule();
  const id = c.req.param("id");
  if (!ObjectId.isValid(id)) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "Invalid draft id" } };
    return c.json(body, 400);
  }
  try {
    const result = await withDb(c.env, async (db) => {
      const draft = await db.collection("recipe_drafts").findOne({ _id: new ObjectId(id) });
      if (!draft) return { notFound: true as const };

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

      const cost = costRecipe(draft as unknown as Recipe, resolveFn, ingredientsMap, priceMap, quarantinedNames);
      return { lines: cost.lines };
    });

    if ("notFound" in result) {
      const body: ApiResponse<never> = { ok: false, error: { code: "not_found", message: "Draft not found" } };
      return c.json(body, 404);
    }
    const body: ApiResponse<RecipeCostLine[]> = { ok: true, data: result.lines as unknown as RecipeCostLine[] };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] recipe-drafts cost-lines error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "internal_error", message: "Failed to compute cost lines" } };
    return c.json(body, 502);
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractTagJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1]! : trimmed;
  return JSON.parse(candidate);
}

interface BackfillTagsAndImagesResult {
  id: string;
  title: string;
  oldTags: string[];
  newTags: string[];
  oldMealType: string | undefined;
  newMealType: string | undefined;
  imageFound: boolean;
}

interface BackfillTagsAndImagesSummary {
  dryRun: boolean;
  processed: number;
  succeeded: number;
  failed: number;
  nextAfterId: string | null;
  results: BackfillTagsAndImagesResult[];
}

/**
 * Tags to store after an LLM re-classify of a recipe_drafts doc: the model's string tags (or the
 * old tags if it gave none), then the same dairy-free and vegetarian/vegan guards as the daily draft job. Tolerates
 * messy old drafts (non-string tags / ingredient names) instead of throwing. Exported for tests.
 */
export function reclassifiedDraftTags(modelTags: unknown, oldTags: string[], ingredients: unknown): string[] {
  const base = Array.isArray(modelTags) ? modelTags : oldTags;
  const tags = base.filter((t): t is string => typeof t === "string");
  const names = (Array.isArray(ingredients) ? ingredients : []).map((g) => ({ name: String((g as { name?: unknown } | null)?.name ?? "") }));
  const dairyGuarded = stripDairyFreeTagIfDairy({ tags, ingredients: names }).recipe;
  const guarded = stripVegTagsIfMeat(dairyGuarded).recipe.tags;
  // Same array back when nothing changed: the summary's "succeeded" count compares by reference.
  const unchanged = guarded.length === oldTags.length && guarded.every((t, i) => t === oldTags[i]);
  return unchanged ? oldTags : guarded;
}

/** HANDOFF_recipe-drafts-batch-regenerate.md — backfills tags/mealType/imageUrl on existing
 * pending drafts using the improved classify prompt + Pexels lookup, WITHOUT touching
 * title/description/ingredients/steps/servings/prepTimeMinutes/cookTimeMinutes (Jackie's explicit
 * scope decision — she'd already reviewed some drafts' ingredients and didn't want them replaced). */
adminRecipeDraftsRouter.post("/backfill-tags-and-images", async (c) => {
  const write = c.req.query("write") === "true";
  const limit = Math.max(1, Number(c.req.query("limit")) || 50);
  const afterIdParam = c.req.query("afterId");
  const { ObjectId } = await getMongoModule();
  if (afterIdParam && !ObjectId.isValid(afterIdParam)) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "Invalid afterId" } };
    return c.json(body, 400);
  }

  try {
    const results: BackfillTagsAndImagesResult[] = [];
    const summary = await withDb(c.env, async (db) => {
      const filter: Document = { status: "pending" };
      if (afterIdParam) filter._id = { $gt: new ObjectId(afterIdParam) };
      const drafts = await db.collection("recipe_drafts").find(filter).sort({ _id: 1 }).limit(limit).toArray();

      // G2: one shared set so this run never gives two drafts the same photo (dry run included).
      const usedPhotos = await usedPexelsIds(c.env).catch(() => new Set<string>());
      for (const draft of drafts) {
        const id = (draft._id as ObjectIdType).toString();
        const title = draft.title as string;
        const oldTags = (draft.tags as string[]) ?? [];
        const oldMealType = draft.mealType as string | undefined;

        try {
          const prompt = buildTagClassifyPrompt({
            title,
            description: (draft.description as string) ?? "",
            ingredients: draft.ingredients as Array<{ name: string; quantity: number; unit: string }>,
            // Old drafts can hold object steps — the builder normalizes them (no "[object Object]" in the prompt).
            steps: draft.steps,
          });
          const tagRes = await fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: { Authorization: `Bearer ${c.env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              model: c.env.OPENROUTER_MODEL,
              messages: [{ role: "user", content: prompt }],
              response_format: { type: "json_object" },
            }),
          });
          if (!tagRes.ok) throw new Error(`OpenRouter ${tagRes.status}`);
          const tagJson = (await tagRes.json()) as { choices?: Array<{ message?: { content?: string } }> };
          const content = tagJson.choices?.[0]?.message?.content;
          if (!content) throw new Error("Empty OpenRouter response");
          const parsed = extractTagJson(content) as { tags?: unknown; mealType?: unknown };
          // Dairy-free guard before the write, so the dry-run output shows exactly what gets stored.
          const newTags = reclassifiedDraftTags(parsed.tags, oldTags, draft.ingredients);
          const newMealType = typeof parsed.mealType === "string" ? parsed.mealType : oldMealType;

          const imageUrl = await findRecipePhoto(c.env, title, { used: usedPhotos }).catch(() => null);

          if (write) {
            await db.collection("recipe_drafts").updateOne(
              { _id: draft._id as ObjectIdType },
              { $set: { tags: newTags, mealType: newMealType, imageUrl } },
            );
          }
          results.push({ id, title, oldTags, newTags, oldMealType, newMealType, imageFound: !!imageUrl });
        } catch (err) {
          console.error("[uiu-api] backfill-tags-and-images item error:", id, err instanceof Error ? err.message : String(err));
          results.push({ id, title, oldTags, newTags: oldTags, oldMealType, newMealType: oldMealType, imageFound: false });
        }
        // OpenRouter/Pexels rate limit — same 250ms lesson as backfill-images.
        await sleep(250);
      }

      const nextAfterId = drafts.length === limit ? (drafts[drafts.length - 1]!._id as ObjectIdType).toString() : null;
      const succeeded = results.filter((r) => r.newTags !== r.oldTags || r.imageFound).length;
      const body: BackfillTagsAndImagesSummary = {
        dryRun: !write,
        processed: results.length,
        succeeded,
        failed: results.length - succeeded,
        nextAfterId,
        results,
      };
      return body;
    });

    const body: ApiResponse<BackfillTagsAndImagesSummary> = { ok: true, data: summary };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] backfill-tags-and-images error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "internal_error", message: "Failed to backfill tags and images" } };
    return c.json(body, 502);
  }
});

adminRecipeDraftsRouter.post("/run", async (c) => {
  const write = c.req.query("write") === "true";
  try {
    const summary = await dailyRecipeDraft(c.env, !write);
    const body: ApiResponse<DailyRecipeDraftSummary> = { ok: true, data: summary };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] recipe-drafts run error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "internal_error", message: "Failed to run dailyRecipeDraft" } };
    return c.json(body, 502);
  }
});

adminRecipeDraftsRouter.post("/:id/approve", async (c) => {
  const { ObjectId } = await getMongoModule();
  const id = c.req.param("id");
  if (!ObjectId.isValid(id)) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "Invalid draft id" } };
    return c.json(body, 400);
  }
  try {
    const result = await withDb(c.env, (db) => approveRecipeDraft(db, c.env, id));

    if ("notFound" in result) {
      const body: ApiResponse<never> = { ok: false, error: { code: "not_found", message: "Draft not found" } };
      return c.json(body, 404);
    }
    if ("alreadyDecided" in result) {
      const body: ApiResponse<never> = { ok: false, error: { code: "conflict", message: "Draft is not pending" } };
      return c.json(body, 409);
    }
    if ("nearDuplicate" in result) {
      const m = result.nearDuplicate;
      const body: ApiResponse<never> = {
        ok: false,
        error: { code: "near_duplicate", message: `Too similar to "${m.title}" (${m.rule}: title ${m.titleJaccard}, ingredients ${m.ingredientJaccard}) — reject it or edit before approving` },
      };
      return c.json(body, 409);
    }
    if ("noSteps" in result) {
      const body: ApiResponse<never> = { ok: false, error: { code: "no_steps", message: "Draft has no usable steps — edit the steps before approving" } };
      return c.json(body, 409);
    }
    const body: ApiResponse<{ recipeId: string }> = { ok: true, data: { recipeId: result.insertedId } };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] recipe-drafts approve error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "db_error", message: "Failed to approve draft" } };
    return c.json(body, 502);
  }
});

adminRecipeDraftsRouter.post("/:id/reject", async (c) => {
  const { ObjectId } = await getMongoModule();
  const id = c.req.param("id");
  if (!ObjectId.isValid(id)) {
    const body: ApiResponse<never> = { ok: false, error: { code: "bad_request", message: "Invalid draft id" } };
    return c.json(body, 400);
  }
  const payload = await c.req.json().catch(() => null);
  const rejectedReason = payload && typeof payload === "object" && typeof (payload as Record<string, unknown>).rejectedReason === "string"
    ? ((payload as Record<string, unknown>).rejectedReason as string)
    : undefined;
  try {
    const result = await withDb(c.env, (db) => rejectRecipeDraft(db, id, { rejectedReason }));
    if ("notFound" in result) {
      const body: ApiResponse<never> = { ok: false, error: { code: "not_found", message: "Draft not found or not pending" } };
      return c.json(body, 404);
    }
    const body: ApiResponse<{ id: string }> = { ok: true, data: { id } };
    return c.json(body);
  } catch (err) {
    console.error("[uiu-api] recipe-drafts reject error:", err instanceof Error ? err.message : String(err));
    const body: ApiResponse<never> = { ok: false, error: { code: "db_error", message: "Failed to reject draft" } };
    return c.json(body, 502);
  }
});

// ---------------------------------------------------------------------------------------------
// Triage overrides (services/recipeDraftOverride.ts). Both dry-run unless ?write=true.
//   POST /:id/reopen         body { by?, note? }   rejected → pending (keeps original reason in reopenHistory)
//   POST /:id/force-approve  body { by?, note }    pending → approved, skips near-duplicate + same-dish checks
// ---------------------------------------------------------------------------------------------
function overrideStatusError(c: any, result: { notFound: true } | { wrongStatus: string }, expected: string) {
  if ("notFound" in result) {
    return c.json({ ok: false, error: { code: "not_found", message: "Draft not found" } } satisfies ApiResponse<never>, 404);
  }
  return c.json({ ok: false, error: { code: "conflict", message: `Draft status is "${result.wrongStatus}", expected "${expected}"` } } satisfies ApiResponse<never>, 409);
}

adminRecipeDraftsRouter.post("/:id/reopen", async (c) => {
  const { ObjectId } = await getMongoModule();
  const id = c.req.param("id");
  if (!ObjectId.isValid(id)) {
    return c.json({ ok: false, error: { code: "bad_request", message: "Invalid draft id" } } satisfies ApiResponse<never>, 400);
  }
  const payload = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const parsedNote = parseNote(payload.note, false);
  if ("error" in parsedNote) return c.json({ ok: false, error: { code: "bad_request", message: parsedNote.error } } satisfies ApiResponse<never>, 400);
  const write = c.req.query("write") === "true";
  try {
    const result = await withDb(c.env, (db) => reopenRecipeDraft(db, id, { by: parseBy(payload.by), note: parsedNote.note, write }));
    if ("notFound" in result || "wrongStatus" in result) return overrideStatusError(c, result, "rejected");
    return c.json({ ok: true, data: result } satisfies ApiResponse<typeof result>);
  } catch (err) {
    console.error("[uiu-api] recipe-drafts reopen error:", err instanceof Error ? err.message : String(err));
    return c.json({ ok: false, error: { code: "db_error", message: "Failed to reopen draft" } } satisfies ApiResponse<never>, 502);
  }
});

adminRecipeDraftsRouter.post("/:id/force-approve", async (c) => {
  const { ObjectId } = await getMongoModule();
  const id = c.req.param("id");
  if (!ObjectId.isValid(id)) {
    return c.json({ ok: false, error: { code: "bad_request", message: "Invalid draft id" } } satisfies ApiResponse<never>, 400);
  }
  const payload = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const parsedNote = parseNote(payload.note, true);
  if ("error" in parsedNote) return c.json({ ok: false, error: { code: "bad_request", message: parsedNote.error } } satisfies ApiResponse<never>, 400);
  const write = c.req.query("write") === "true";
  try {
    const result = await withDb(c.env, (db) => forceApproveRecipeDraft(db, c.env, id, { by: parseBy(payload.by), note: parsedNote.note!, write }));
    if ("notFound" in result || "wrongStatus" in result) return overrideStatusError(c, result, "pending");
    if ("noSteps" in result) {
      return c.json({ ok: false, error: { code: "no_steps", message: "Draft has no usable steps — edit the steps before approving" } } satisfies ApiResponse<never>, 409);
    }
    return c.json({ ok: true, data: result } satisfies ApiResponse<typeof result>);
  } catch (err) {
    console.error("[uiu-api] recipe-drafts force-approve error:", err instanceof Error ? err.message : String(err));
    return c.json({ ok: false, error: { code: "db_error", message: "Failed to force-approve draft" } } satisfies ApiResponse<never>, 502);
  }
});

// ---------------------------------------------------------------------------------------------
// Auto-triage from the admin UI (services/recipeDraftTriage.ts). Same rules + same approve/reject
// functions as scripts/triage_recipe_drafts.cjs, but runs inside the Worker (which reaches Atlas).
//   POST /triage/plan      read-only: counts, reasons, samples, id lists
//   POST /triage/apply     body { ids: string[] (≤10), batchId?: string } — omit batchId on the first chunk
//   POST /triage/rollback  body { batchId, write?: boolean } — dry-run unless write === true
// ---------------------------------------------------------------------------------------------
function triageError(c: any, where: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[uiu-api] recipe-drafts ${where} error:`, message);
  if (message.startsWith("sanity gate")) {
    return c.json({ ok: false, error: { code: "sanity_gate", message } } satisfies ApiResponse<never>, 409);
  }
  return c.json({ ok: false, error: { code: "db_error", message: `${where} failed` } } satisfies ApiResponse<never>, 502);
}

adminRecipeDraftsRouter.post("/triage/plan", async (c) => {
  try {
    const plan = await withDb(c.env, (db) => planTriage(db));
    return c.json({ ok: true, data: plan } satisfies ApiResponse<typeof plan>);
  } catch (err) {
    return triageError(c, "triage plan", err);
  }
});

adminRecipeDraftsRouter.post("/triage/apply", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown; batchId?: unknown } | null;
  const ids = Array.isArray(body?.ids) ? body!.ids.filter((x): x is string => typeof x === "string" && /^[0-9a-f]{24}$/.test(x)) : [];
  if (ids.length === 0 || ids.length > APPLY_CHUNK_MAX || ids.length !== (body?.ids as unknown[]).length) {
    return c.json({ ok: false, error: { code: "bad_request", message: `ids must be 1-${APPLY_CHUNK_MAX} draft ids` } } satisfies ApiResponse<never>, 400);
  }
  if (body?.batchId !== undefined && !isValidBatchId(body.batchId)) {
    return c.json({ ok: false, error: { code: "bad_request", message: "invalid batchId" } } satisfies ApiResponse<never>, 400);
  }
  const batchId = isValidBatchId(body?.batchId) ? body!.batchId : newBatchId();
  try {
    const result = await withDb(c.env, (db) => applyTriageChunk(db, c.env, ids, batchId));
    return c.json({ ok: true, data: result } satisfies ApiResponse<typeof result>);
  } catch (err) {
    return triageError(c, "triage apply", err);
  }
});

adminRecipeDraftsRouter.post("/triage/rollback", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { batchId?: unknown; write?: unknown } | null;
  if (!isValidBatchId(body?.batchId)) {
    return c.json({ ok: false, error: { code: "bad_request", message: "invalid batchId" } } satisfies ApiResponse<never>, 400);
  }
  const batchId = body!.batchId as string;
  try {
    const result = await withDb(c.env, (db) => rollbackTriageBatch(db, batchId, body?.write === true));
    return c.json({ ok: true, data: result } satisfies ApiResponse<typeof result>);
  } catch (err) {
    return triageError(c, "triage rollback", err);
  }
});
