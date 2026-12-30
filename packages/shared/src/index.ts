/**
 * @uiu/shared — single source of truth for domain types shared by apps/web and apps/api.
 *
 * These mirror the migrated MongoDB Atlas collections (cluster `uiu-pwa-v2`, db `useitup`):
 *   recipes, canonical_ingredients, canonical_price_cache, recipe_cost.
 * Keep field names in sync with the DB; both frontend and backend import from here so the
 * interface never drifts.
 */

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** MongoDB ObjectId serialized as a 24-char hex string over HTTP. */
export type ObjectIdHex = string;

/** ISO-8601 timestamp string. */
export type ISODate = string;

// ---------------------------------------------------------------------------
// Recipes  (collection: recipes — 197 curated: 190 public + 7 private)
//
// Field presence audited 2026-07-24 across all 197 live documents (see
// apps/api/_audit_recipes.mjs, not committed). Required = present on 197/197 docs;
// optional = present on a subset. Nested ingredients[] audited across all 2043 line items.
// ---------------------------------------------------------------------------

export interface RecipeIngredient {
  /** As written in the source recipe, e.g. "diced tomatoes" — present on all 2043/2043 items. */
  name: string;
  quantity: number;
  unit: string;
  /** Present on 71/2043 items only. */
  notes?: string;
  /**
   * Resolved canonical ingredient name, when matched by the cost engine — NOT a field on the
   * raw document (0/2043); populated at read time by joining against canonical_ingredients.
   */
  canonicalName?: string;
}

export interface RecipeNutrition {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  /** Present on 126/197 recipes. */
  fiber?: number;
  /** Present on 3/197 recipes. */
  sugar?: number;
  /** Present on 3/197 recipes. */
  sodium?: number;
  /**
   * Share (0..1) of non-pantry / non-water / non-salt ingredient lines that contributed kcal
   * (nutritionGrams.ts, 2026-10-12). Absent on recipes whose nutrition predates that function.
   */
  nutritionLineCoverage?: number;
}

export interface Recipe {
  _id: ObjectIdHex;
  title: string;
  description: string;
  isPublic: boolean;
  /** null for system/public recipes; set for user-authored drafts. */
  userId: ObjectIdHex | null;
  ingredients: RecipeIngredient[];
  steps: string[];
  tags: string[];
  servings: number;
  prepTimeMinutes: number;
  cookTimeMinutes: number;
  imageUrl: string;
  nutrition: RecipeNutrition;
  source: string;
  sourcePlatform: string | null;
  collectionIds: ObjectIdHex[];
  isFavorite: boolean;
  viewCount: number;
  favoriteCount: number;
  __v: number;
  createdAt: ISODate;
  updatedAt: ISODate;
  /** Present on 161/197 recipes. */
  sourceUrl?: string;
  /** Present on 159/197 recipes. */
  cacheKey?: string;
  /** Present on 99/197 recipes. */
  cuisineType?: string | null;
  /** Present on 44/197 recipes. */
  enrichmentAttempted?: boolean;
  /** Present on 44/197 recipes. */
  nutritionAttempted?: boolean;
  /** Present on 37/197 recipes. */
  mealType?: string;
  /** Present on 22/197 recipes. */
  imageAttempted?: boolean;
  /** Present on 22/197 recipes. */
  isDeleted?: boolean;
  /** Set by ingredientTextGuard() when a write path's ingredient lines look like an
   * unparsed label/blob rather than a real recipe (see HANDOFF_recipe-import-french-label-bug-execute.md).
   * Already present as a bare field (no type) on themealdb_import.cjs docs; added here so
   * TS write paths (adminRecipeDrafts/adminRecipes) can set it too. */
  needs_review?: boolean;
  /** Present on 71/1006 recipes — set by scripts/mark_nutrition_unavailable.cjs for recipes where
   * the cost engine resolved zero ingredient lines to nutrition data (matchedLines===0, see
   * scripts/recompute_recipes_nutrition.cjs). `nutrition` on these docs is a stale/never-computed
   * {0,0,0,0} snapshot, not a genuine zero — UI must show "Nutrition not available" instead of it. */
  nutritionUnavailable?: boolean;
  /** Set only when this recipe was created by scripts/triage_recipe_drafts.cjs's auto-approve
   * path (cc_prompt_recipe_drafts_auto_triage.md, 2026-10-08) instead of a human admin click —
   * lets the admin UI's "Auto-approved" filter chip find them, and lets
   * rollback_recipe_drafts_triage.cjs find exactly what one batch run created. */
  autoApprovedBatchId?: string;
  /** Owner of a private user recipe (Clerk id). Absent on public/system recipes. */
  clerkUserId?: string;
  /** How a user recipe was created: "jsonld" | "oembed-caption" | "manual-paste" | "photo-ocr" | "video-ai" | "manual". */
  importMethod?: string;
  /** Why a recipe was taken out of the public library (e.g. "duplicate-2026-11-06b", "fridge-duplicate"). */
  withdrawnReason?: string;
  /** Title of the public recipe this one duplicates (fridge-generated duplicates, 2026-11-06). */
  duplicateOf?: string;
}

// ---------------------------------------------------------------------------
// Recipe list  (GET /api/recipes response shape — trimmed fields + joined cost)
// ---------------------------------------------------------------------------

/** Cost summary joined from recipe_cost for the list view. Null when not yet computed. */
export interface RecipeListItemCost {
  basket: number;
  currency: "GBP";
  perServing: number;
  /** From RecipeCost.adjustedCoveragePct (post pantry/junk-line exclusion) — NOT the raw RecipeCost.coveragePct. */
  adjustedCoveragePct: number;
}

/**
 * Coverage-aware price display (cc_prompt_recipe_data_cleanup.md Part 1). A recipe's cost is only
 * as trustworthy as the share of its ingredient lines that actually have a price:
 * >= 80 → show the number, 50..80 → "£X.XX+" (a floor, not the real cost), < 50 → no number.
 * `adjustedCoveragePct` is a 0..100 percent (post pantry/junk exclusion), NOT a 0..1 fraction.
 */
export const COST_COVERAGE_FULL_PCT = 80;
export const COST_COVERAGE_MIN_PCT = 50;

export type CostDisplayTier = "full" | "partial" | "unavailable";

export const COST_PARTIAL_NOTE = "Some ingredients aren't priced yet";
export const COST_UNAVAILABLE_LABEL = "Price unavailable";

/** Unknown coverage (null/undefined/NaN) is treated as "unavailable" — an unverifiable number isn't shown. */
export function costDisplayTier(coveragePct: number | null | undefined): CostDisplayTier {
  if (coveragePct == null || !Number.isFinite(coveragePct)) return "unavailable";
  if (coveragePct >= COST_COVERAGE_FULL_PCT) return "full";
  if (coveragePct >= COST_COVERAGE_MIN_PCT) return "partial";
  return "unavailable";
}

/** True when a total built from this recipe understates the real cost (partial or unavailable price). */
export function costIsIncomplete(coveragePct: number | null | undefined): boolean {
  return costDisplayTier(coveragePct) !== "full";
}

export interface CostDisplay {
  tier: CostDisplayTier;
  /** "£1.23", "£1.23+" or "Price unavailable". */
  text: string;
  /** Tooltip / note — only set for the "partial" tier. */
  note?: string;
}

export function formatCostWithCoverage(value: number, coveragePct: number | null | undefined): CostDisplay {
  const tier = costDisplayTier(coveragePct);
  if (tier === "unavailable") return { tier, text: COST_UNAVAILABLE_LABEL };
  const amount = `£${value.toFixed(2)}`;
  if (tier === "partial") return { tier, text: `${amount}+`, note: COST_PARTIAL_NOTE };
  return { tier, text: amount };
}

/**
 * "Prices checked Oct 2026" — month + year of `recipe_cost.priceCacheStamp` (epoch ms = newest
 * canonical_price_cache fetched_at). Null for 0 / missing / non-finite so the caller shows nothing.
 * Always en-GB / Europe/London so the server render and the browser agree.
 */
export function formatPricesChecked(stamp: number | null | undefined): string | null {
  if (typeof stamp !== "number" || !Number.isFinite(stamp) || stamp <= 0) return null;
  const month = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric", timeZone: "Europe/London" }).format(new Date(stamp));
  return `Prices checked ${month}`;
}

/**
 * The 12 canonicals whose price_basis is "stock_cube_made_up" (broth / stock / bouillon priced as stock cubes
 * made up with water). An explicit list, NOT a name regex: "water or vegetable broth" and "milk or chicken
 * broth" match /broth/ but are not priced that way. Display-only — never feeds costRecipe(). If price_basis
 * is ever set on another canonical, add it here.
 */
export const STOCK_CUBE_MADE_UP_CANONICALS: ReadonlySet<string> = new Set([
  "beef bouillon",
  "beef bouillon cubes",
  "beef broth",
  "brown stock",
  "chicken broth",
  "chicken or fish broth",
  "chicken stock",
  "condensed beef broth or consommé",
  "stock",
  "vegetable broth",
  "vegetable or fish broth, hot",
  "vegetable stock",
]);
export const STOCK_PRICED_LABEL = "Priced as stock cube, made up";

/** Shown instead of "Price unavailable" for an unpriced line whose canonical is a pantry staple (salt, pepper…). Display only. */
export const PANTRY_STAPLE_LABEL = "Pantry staple";
export const STOCK_PRICE_NOTE = "Stock and broth are priced as stock cubes made up with water.";

export function isStockLikeName(canonicalName: string | null | undefined): boolean {
  return !!canonicalName && STOCK_CUBE_MADE_UP_CANONICALS.has(canonicalName.toLowerCase().trim());
}

/**
 * Price of ONE serving from a recipe_cost summary, or null when it can't be trusted
 * (missing cost, non-finite / non-positive perServing). Lists and price filters use this so a
 * recipe card, the price buckets and the detail page ("Cost per serving") always show the same number.
 */
export function recipePerServingPrice(cost: { perServing?: number | null } | null | undefined): number | null {
  const v = cost?.perServing;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** A money total with a trailing "+" when any contributing recipe's price was partial/unavailable. */
export function formatTotalWithIncomplete(value: number, incomplete: boolean): string {
  const amount = value > 0 ? `£${value.toFixed(2)}` : "£0.00";
  return incomplete && value > 0 ? `${amount}+` : amount;
}

export interface RecipeListItem {
  _id: ObjectIdHex;
  title: string;
  description: string;
  imageUrl: string;
  cookTimeMinutes: number;
  prepTimeMinutes: number;
  servings: number;
  tags: string[];
  /** Present on 37/197 recipes — falls back to a tags[] match on the client when absent. */
  mealType?: string;
  nutrition: RecipeNutrition;
  cost: RecipeListItemCost | null;
  /** ingredients.length — trimmed count for the list-card meta line, not the full array. */
  ingredientCount: number;
  /** Projected from Recipe.enrichmentAttempted — lets the client distinguish "still calculating"
   * from "enrichment ran and genuinely found nothing" (HANDOFF_recipe-missing-ingredients-enrichment.md §3). */
  enrichmentAttempted?: boolean;
  /** Projected from Recipe.nutritionUnavailable — see that field's doc comment. */
  nutritionUnavailable?: boolean;
  /** recipes.updatedAt normalised to an ISO-8601 string (stored as BSON Date on older docs,
   * ISO string on v2-written ones); omitted when missing/unparseable. Tracks recipe-content
   * writes (create, admin edit, image change, owner edit) — NOT price refreshes, which only
   * touch recipe_cost. Used for sitemap lastmod. */
  updatedAt?: ISODate;
}

export interface RecipeListPage {
  items: RecipeListItem[];
  page: number;
  limit: number;
  total: number;
}

// ---------------------------------------------------------------------------
// Recipe detail  (GET /api/recipes/:id response shape — full Recipe + joined cost)
// ---------------------------------------------------------------------------

/** One priced (or unpriceable) ingredient line for the detail view, trimmed from RecipeCostLine. */
export interface RecipeDetailCostLine {
  rawName: string;
  quantity: number;
  rawUnit: string;
  priceable: boolean;
  /** Present only when priceable. */
  lineCost?: number;
  /** Present only when priceable. */
  store?: string;
  /** Present only when priceable. */
  productTitle?: string | null;
  canonicalName?: string;
  /** True only on an unpriced line whose canonical is_pantry / pantry_staple — display-only ("Pantry staple"). */
  isPantry?: boolean;
  /** Converted value in normUnit — present only when priceable (conversion succeeded). */
  normValue?: number;
  /** g | ml | pc — matches RecipeCostLine.normUnit. Present only when priceable. */
  normUnit?: "g" | "ml" | "pc";
}

export interface RecipeDetailCost extends RecipeListItemCost {
  lines: RecipeDetailCostLine[];
  /** recipe_cost.priceCacheStamp (epoch ms) — drives "Prices checked <Mon YYYY>". 0/absent → not shown. */
  priceCacheStamp?: number;
}

export interface RecipeDetail extends Recipe {
  cost: RecipeDetailCost | null;
}

// ---------------------------------------------------------------------------
// Shared small structures used by price cache / recipe cost below.
// ---------------------------------------------------------------------------

/** Pack size, e.g. { qty: 500, unit: "ml" }. */
export interface Pack {
  qty: number;
  unit: string;
}

/** Unit price. unit is "g_or_ml" (metric) or "each" (count); n = listings used to compute it. */
export interface PerUnit {
  value: number;
  unit: "g_or_ml" | "each";
  n: number;
}

// ---------------------------------------------------------------------------
// Canonical ingredients  (collection: canonical_ingredients — 741 docs)
//
// Field presence audited 2026-07-24 across all 741 live documents. Field is
// `canonical_name` (snake_case) — do not confuse with the camelCase name used elsewhere
// in this file for other collections (those are unaudited as of this pass).
// ---------------------------------------------------------------------------

export interface CanonicalIngredient {
  _id: ObjectIdHex;
  /** Unique key — enforced by unique index `canonical_name_1`. Join key into price cache / recipe lines. */
  canonical_name: string;
  aliases: string[];
  /** Observed values: g(627) ml(94) pc(12) g+pc(6) kg(1) leaf(1). */
  display_unit: string;
  is_combo: boolean;
  is_priceable: boolean;
  pantry_staple: boolean;
  /** Weight per item in grams. Null on 689/741 (93%) — source of the missing_per_item_g cost gap. */
  per_item_g: number | null;
  recipe_count: number;
  reference_pack: Pack | null;
  source: "seed" | "merge" | "manual_fill";
  /** S=solid(622) L=liquid(94) C=count(25). */
  type: "S" | "L" | "C";
  updated_at: ISODate;
  /** Grams per cup. Null on 482/737 — source of the missing_density_cup cost gap. */
  density_cup?: number | null;
  /** Present on 106/741 docs (quarantine workflow from the 2026-07 canonical merge). */
  quarantine?: boolean;
  /** Present on 106/741 docs. */
  quarantined_at?: ISODate;
  /** Present on 106/741 docs. */
  quarantined_reason?: string;
  /** Present on 26/741 docs. */
  needs_review?: boolean;
  /** Present on 17/741 docs. */
  known_gap?: boolean;
  /** Present on 16/741 docs. */
  known_gap_reason?: string;
  /** Present on 10/741 docs. */
  is_pantry?: boolean;
  /** Present on 9/741 docs. */
  query_alias?: string;
  /** CoFID lookup (HANDOFF_recipe-expansion.md Part A). Present on 247/741 docs — verified against production Atlas 2026-07-31; the rest have no matched CoFID row yet. */
  nutrition_per_100g?: {
    kcal: number;
    protein: number;
    carbs: number;
    fat: number;
  };
}

// ---------------------------------------------------------------------------
// Price cache  (collection: canonical_price_cache — 635 docs)
//
// Field presence audited 2026-07-24 across all 635 live documents (uiu-migration
// export, same batch imported into the new cluster). The previous version of this
// type was almost entirely wrong: none of its top-level camelCase fields
// (canonicalName/price/currency/unit/store/productTitle/fetchedAt) exist on the
// real document — the actual shape is nested (see below).
// ---------------------------------------------------------------------------

export interface PriceListing {
  store: string;
  title: string;
  price: number;
  /** Null on 5296/8354 listings (63.4%) — no pack means no unit price can be derived. */
  pack: Pack | null;
  source_of_pack: string;
  per_unit: number | null;
}

export interface CanonicalPriceCacheEntry {
  _id: ObjectIdHex;
  /** snake_case. Joins to canonical_ingredients.canonical_name. */
  canonical_name: string;
  /** Null on 18/635 (2.8%) — no price found at all. */
  cheapest: {
    store: string;
    price: number;
    /** Present on 312/617 (50.6%) of non-null cheapest entries. */
    title?: string;
  } | null;
  /** high(533) price_only(68) none(18) low(16). */
  confidence: "high" | "low" | "none" | "price_only";
  listings: PriceListing[];
  metadata: {
    source: string;
    query_used: string;
    reference_pack_used: Pack | null;
    raw_listing_count: number;
    attempts: number;
    fetched_at: ISODate;
  };
  n_supermarkets: number;
  needs_review: boolean;
  /** Null on 561/635 (88.3%). */
  per_unit_count: PerUnit | null;
  /** Null on 113/635 (17.8%). */
  per_unit_metric: PerUnit | null;
}

// ---------------------------------------------------------------------------
// Recipe cost  (collection: recipe_cost — computed cache / verification baseline)
//
// Field presence audited 2026-07-24 across recipe_cost_NEW.json (197 docs, engine
// output not yet inserted into DB) and recipe_cost.SNAPSHOT.json (214 docs, already
// in DB — new cluster has an empty recipe_cost collection, this type was audited
// from the export files, not a live query). The previous version of this type had
// only 3 fields, and `coverage` was documented as a 0..1 fraction — the real field
// is `coveragePct`, a 0..100 percent (sample values: 60, 75, 66.67).
// ---------------------------------------------------------------------------

export type UnpriceableReason =
  | "no_price_in_cache" // 149
  | "missing_per_item_g_and_count_price" // 139
  | "unit_unconvertible" // 136
  | "missing_density_cup" // 108
  | "unresolved" //  84
  | "known_gap" //  16
  | "unmapped_unit" //  14
  | "no_price_for_bucket"; //   6

export interface RecipeCostLine {
  priceable: boolean;
  rawName: string;
  quantity: number;
  /** May be an empty string. */
  rawUnit: string;
  /** Present on 1959/2043 (95.9%) — absent when name resolution failed. */
  canonical_name?: string;
  isPantry?: boolean;
  /** metric(1143) | count(254). Only present when priceable. */
  bucket?: "metric" | "count";
  normValue?: number;
  /** g(822) | ml(315) | pc(254). */
  normUnit?: "g" | "ml" | "pc";
  perUnit?: number;
  lineCost?: number;
  displayNote?: string | null;
  /** Only present in the NEW engine output, not SNAPSHOT — engine version drift. */
  store?: string;
  /** Same as above, NEW only. */
  productTitle?: string | null;
  /** Only present when priceable is false. */
  reason?: UnpriceableReason;
}

export interface RecipeCost {
  /** Absent on fresh engine output (recipe_cost_NEW.json) — populated once inserted into DB. */
  _id?: ObjectIdHex;
  /** FK to recipes._id. Unlike the other ObjectIdHex fields in this file, this one is NOT a
   * wire-serialized hex string — it's stored as a raw BSON ObjectId in Mongo (recipes.ts,
   * mealPlan.ts, mealPlanGenerator.ts, precomputeRecipeCosts.ts, recipeImport.ts, fridgeRecipeGen.ts
   * and recipeDraftApproval.ts all query/insert it as `recipe._id` directly, never `.toString()`'d).
   * The ObjectIdHex alias here is a type-level simplification (this field isn't sent over HTTP on
   * its own), not a claim about actual storage shape — don't `.toString()` it when writing this doc. */
  recipeId: ObjectIdHex;
  /** Total basket cost in GBP. */
  basket: number;
  currency: "GBP";
  /** Percent 0..100, NOT a 0..1 fraction. */
  coveragePct: number;
  /** Percent 0..100, after excluding pantry/junk lines. */
  adjustedCoveragePct: number;
  totalLines: number;
  priceableCount: number;
  /** Line counts/totals after excluding pantry/junk lines. */
  adjustedTotal: number;
  adjustedPriceable: number;
  pantryLineCount: number;
  junkLineCount: number;
  perServing: number;
  lines: RecipeCostLine[];
  /** e.g. { unit_unconvertible: 2, missing_density_cup: 1 }. */
  unpriceableReasons: Partial<Record<UnpriceableReason, number>>;
  computedAt: ISODate;
  priceCacheStamp: number;
}

// ---------------------------------------------------------------------------
// Meal plan  (collection: meal_plans — one document per planned meal slot,
// grouped under a meal_plan_sets "Plan card" — see
// HANDOFF_meal-planner-multi-plan-library.md. Up to 4 plan cards, at most one
// isActive:true; only the active plan drives Home/Fridge/tonight-suggestion.)
// ---------------------------------------------------------------------------

export type MealSlot = "breakfast" | "lunch" | "dinner" | "snack";

export interface MealPlanEntry {
  _id: ObjectIdHex;
  /** FK to meal_plan_sets._id — which Plan card this entry belongs to. */
  planId: ObjectIdHex;
  /** Position within the plan's own 7-day grid, 1=Mon...7=Sun — not tied to a
   * real calendar date (a plan card has no start date). */
  dayIndex: number;
  mealSlot: MealSlot;
  recipeId: ObjectIdHex;
  /** Always 1 unless the client explicitly overrides it — the app has no per-meal
   * headcount setting, so cost/calories are never scaled by this (they're stored
   * and displayed as the recipe's own per-serving values). */
  servings: number;
  createdAt: ISODate;
}

/** MealPlanEntry joined with the fields the board needs to render a card, without the full Recipe. */
export interface MealPlanEntryView {
  _id: ObjectIdHex;
  planId: ObjectIdHex;
  dayIndex: number;
  mealSlot: MealSlot;
  recipeId: ObjectIdHex;
  servings: number;
  recipe: {
    title: string;
    imageUrl: string;
    calories: number | null;
    costPerServing: number | null;
    /** recipe_cost.adjustedCoveragePct (0..100); null when no cost doc. Drives the "£X.XX+" /
     * "Price unavailable" display (cc_prompt_recipe_data_cleanup.md Part 1). */
    adjustedCoveragePct: number | null;
    /** Added for Meal Planner V2 Overview macro totals (HANDOFF_meal-planner-plan-v2.md §2.1). */
    protein: number | null;
    carbs: number | null;
    fat: number | null;
    prepTimeMinutes: number;
    cookTimeMinutes: number;
    /** Lowercased raw ingredient names, for the plan card's distinct-ITEMS count (§1). */
    ingredientNames: string[];
    /** Trimmed from recipe_cost.lines, for the Meals tab's per-ingredient price breakdown (§2.2). Empty when no cost doc yet. */
    costLines: RecipeDetailCostLine[];
    /** Projected from Recipe.nutritionUnavailable — see that field's doc comment. */
    nutritionUnavailable?: boolean;
  };
}

export interface MealPlanDaySummary {
  dayIndex: number;
  totalCost: number;
  /** True when any entry's recipe price is partial/unavailable, so totalCost understates (show "+"). */
  costIncomplete: boolean;
  totalCalories: number;
  entries: MealPlanEntryView[];
}

/** collection: meal_plan_sets — one document per Plan card, max 4 total, at most one isActive:true. */
export interface MealPlanSet {
  _id: ObjectIdHex;
  name: string;
  isActive: boolean;
  createdAt: ISODate;
}

/** GET /api/meal-plan-sets list item — aggregated live from meal_plans, no separate cache fields. */
export interface MealPlanSetSummary {
  _id: ObjectIdHex;
  name: string;
  isActive: boolean;
  createdAt: ISODate;
  weekTotalCost: number;
  /** See MealPlanDaySummary.costIncomplete. */
  weekCostIncomplete: boolean;
  weekTotalMeals: number;
  weekTotalCalories: number;
  weekTotalProtein: number;
  weekTotalCarbs: number;
  weekTotalFat: number;
  /** Distinct days with at least one meal — the divisor for £/day and cal/day (not a fixed 7). */
  daysPlanned: number;
  previewByDay: { dayIndex: number; recipeTitle: string }[];
}

/** GET /api/meal-plan-sets/:id — one card's full 7-day board. */
export interface MealPlanSetDetail {
  _id: ObjectIdHex;
  name: string;
  isActive: boolean;
  days: MealPlanDaySummary[];
  weekTotalCost: number;
  /** See MealPlanDaySummary.costIncomplete. */
  weekCostIncomplete: boolean;
  weekTotalCalories: number;
}

export const MEAL_PLAN_SET_LIMIT = 4;

// ---------------------------------------------------------------------------
// AI meal plan generator  (HANDOFF_ai-meal-plan-generator.md Part A)
//
// V1 scope: reads existing recipes/recipe_cost/nutrition, never recomputes cost
// or nutrition. Output is a preview only — nothing is written to meal_plans
// until the caller (Part B UI) confirms and posts each entry individually via
// the existing POST /api/meal-plan route.
// ---------------------------------------------------------------------------

/** How aggressively the generator avoids repeating the same recipe across the plan. */
export type MealPlanVariation = "low" | "medium" | "high";

/**
 * UK FSA 14 allergens. Matching is keyword-based against ingredient names
 * (see ALLERGEN_KEYWORDS in mealPlanGenerator.ts) — NOT a medical-grade
 * check. `canonical_ingredients` has no allergen field (audited 2026-07-29,
 * 0/741 docs), so this is deliberately best-effort for V1.
 */
export const UK_ALLERGENS = [
  "celery",
  "cereals_gluten",
  "crustaceans",
  "eggs",
  "fish",
  "lupin",
  "milk",
  "molluscs",
  "mustard",
  "tree_nuts",
  "peanuts",
  "sesame",
  "soybeans",
  "sulphites",
] as const;
export type UkAllergen = (typeof UK_ALLERGENS)[number];

export interface MealPlanGeneratorInput {
  /** Number of days to generate (1 for a day, 7 for a week, 28-31 for a month). */
  lengthDays: number;
  /** Budget expressed as "per week", scaled internally to lengthDays. */
  weeklyBudgetGBP: number;
  mealSlots: MealSlot[];
  variation: MealPlanVariation;
  /** Free-text cuisine keywords matched against tags/cuisineType. Empty = no preference. */
  cuisines: string[];
  /** Keys into DIETARY_FILTERS (mealPlanGenerator.ts) e.g. "vegetarian", "high-protein". */
  dietary: string[];
  allergens: UkAllergen[];
  /** Free-text dislikes (e.g. "garlic", "onion", "spicy"), matched the same way as allergens. */
  excludeKeywords: string[];
  /** V1: recorded but not used to filter/sort — see handoff "未包" section. */
  marketPriority?: string;
  /** Computed client-side from the wizard's body-goal step, used once and never stored. */
  calorieTargetPerDay?: number;
  /** YYYY-MM-DD; defaults to today (UTC) when omitted. */
  startDate?: string;
}

export interface GeneratedMealSlotEntry {
  mealSlot: MealSlot;
  recipeId: ObjectIdHex;
  title: string;
  imageUrl: string;
  servings: number;
  calories: number | null;
  costPerServing: number | null;
  /** recipe_cost.adjustedCoveragePct (0..100); null when no cost doc. See formatCostWithCoverage(). */
  adjustedCoveragePct: number | null;
}

export interface GeneratedMealPlanDay {
  date: string;
  entries: GeneratedMealSlotEntry[];
  totalCost: number;
  totalCalories: number;
}

export interface GeneratedMealPlanSummary {
  totalMeals: number;
  totalCost: number;
  avgCaloriesPerDay: number;
  /** Total budget for the requested lengthDays (weeklyBudgetGBP scaled), not the weekly figure. */
  budgetGBP: number;
  lengthDays: number;
  /** True if the cuisine preference had to be dropped for at least one slot (pool would've been empty). */
  cuisineFilterRelaxed: boolean;
  /**
   * True if at least one slot's filtered candidate pool was so small the
   * generator had to repeat a recipe already used earlier the same day
   * (see selectMealPlan's same-day dedup rule in mealPlanGenerator.ts).
   */
  poolTooSmallWarning: boolean;
}

export interface GeneratedMealPlan {
  days: GeneratedMealPlanDay[];
  summary: GeneratedMealPlanSummary;
}

// ---------------------------------------------------------------------------
// Health  (HANDOFF_health-tab-v1.md — collections: user_health_profiles,
// weight_logs, meal_logs, nutrition_coach_history. All secret-tier per
// CLAUDE.md §4: at-rest encrypted (Atlas native), never logged to
// console/error output. V1 is single-user, no auth.)
// ---------------------------------------------------------------------------

export type HealthGoal = "lose" | "maintain" | "gain";

/** One doc total in V1 (single user). Manually editable at any time — not a
 * one-shot onboarding step. */
export interface UserHealthProfile {
  heightCm: number;
  weightKg: number;
  goal: HealthGoal;
  targetWeightKg: number;
  updatedAt: ISODate;
}

/** Historical timeline, separate from UserHealthProfile.weightKg (which is
 * just "latest known weight" for quick reads elsewhere). */
export interface WeightLogEntry {
  _id: ObjectIdHex;
  weightKg: number;
  loggedAt: ISODate;
}

export type MealLogSource = "photo" | "barcode" | "manual";

/** "What was actually eaten" — deliberately separate from MealPlanEntry
 * ("what's planned"), never joined. photoUrl is always null in V1: photos are
 * analyzed in-memory (OpenRouter vision) and discarded, same as the Fridge
 * OCR/scan-fridge flow — no image storage pipeline exists in this app. */
export interface MealLogEntry {
  _id: ObjectIdHex;
  photoUrl: string | null;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  description: string;
  loggedAt: ISODate;
  source: MealLogSource;
  /** Barcode entries only (logged after HANDOFF_health-meal-log-edit.md) — the
   * consumed amount and the product's per-100g macros, kept so editing the
   * amount can rescale calories/protein/carbs/fat instead of requiring the
   * user to retype all four numbers. Absent on manual/photo entries and on
   * barcode entries logged before this field existed. */
  quantityG?: number;
  per100g?: { calories: number; protein: number; carbs: number; fat: number };
}

export interface MealLogTotals {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
}

/** Append-only chat log for the AI Nutrition Coach (Part B, not yet built —
 * type land now so the milestone 1 schema is stable). */
export interface NutritionCoachMessage {
  _id: ObjectIdHex;
  role: "user" | "assistant";
  content: string;
  createdAt: ISODate;
}

// ---------------------------------------------------------------------------
// API envelope  (used by apps/api responses, consumed by apps/web)
// ---------------------------------------------------------------------------

export interface ApiOk<T> {
  ok: true;
  data: T;
}

export interface ApiErr {
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

export type ApiResponse<T> = ApiOk<T> | ApiErr;

export interface HealthCheck {
  status: "ok";
  service: string;
  version: string;
  time: ISODate;
}

// ---------------------------------------------------------------------------
// Recipe drafts  (HANDOFF_daily-recipe-draft-agent.md + gap-aware addendum)
//
// New collection `recipe_drafts` — AI-authored candidates awaiting human
// review. Never a source for /api/recipes until approved (copied into
// `recipes`+`recipe_cost` at that point, see adminRecipeDrafts.ts).
// ---------------------------------------------------------------------------

export type RecipeDraftStatus = "pending" | "approved" | "rejected";

/** Which slot×dietary gap (if any) this draft was generated to fill — shown on the admin review card so Jackie can eyeball tag-correctness before approving. */
export interface GapTarget {
  slot: MealSlot;
  dietary: string;
  countBefore: number;
}

export interface RecipeDraft {
  _id: ObjectIdHex;
  title: string;
  description: string;
  ingredients: RecipeIngredient[];
  steps: string[];
  tags: string[];
  mealType?: string;
  servings: number;
  prepTimeMinutes: number;
  cookTimeMinutes: number;
  nutrition: RecipeNutrition;
  status: RecipeDraftStatus;
  createdAt: ISODate;
  /** Dish name from the Spoonacular inspiration, debug-only — never the full Spoonacular text. */
  sourceInspiration: string;
  /** Present only for the 5/20 daily drafts generated to target a specific pool gap. */
  gapTarget?: GapTarget;
  /** Cost preview computed at draft time (same engine as recipe_cost), so the admin card can show adjustedCoveragePct before approval. */
  costPreview?: RecipeListItemCost | null;
  /** Set only for social-import drafts (HANDOFF_recipe-social-import.md). Null/undefined for AI daily drafts. */
  sourceUrl?: string;
  sourcePlatform?: "tiktok" | "instagram" | "facebook" | "pinterest" | "youtube" | null;
  /** Debug field, mirrors sourceInspiration convention — which tier actually produced this draft. */
  importMethod?: "jsonld" | "oembed-caption" | "manual-paste" | "photo-ocr" | "video-ai" | "fridge_generated";
  /** Pexels photo fetched at creation time (HANDOFF_recipe-image-gaps.md §2) — lets the review UI
   * show an image before approve, and lets approve copy it straight into the new Recipe doc
   * instead of re-calling Pexels. Absent/null for older drafts created before this field existed. */
  imageUrl?: string | null;
  /** Set only when status became "rejected" via scripts/triage_recipe_drafts.cjs's auto-reject
   * path or the admin "Reject selected" bulk action (cc_prompt_recipe_drafts_auto_triage.md,
   * 2026-10-08) — human single-reject via POST /:id/reject predates this field and leaves it unset. */
  rejectedReason?: string;
  /** Set only on drafts touched by scripts/triage_recipe_drafts.cjs (auto-approve or
   * auto-reject) — batchId groups everything one run did so rollback_recipe_drafts_triage.cjs
   * can undo exactly one run; reasons is the human-readable rule list that fired. */
  triage?: { batchId: string; action: "auto_approve" | "auto_reject"; reasons: string[]; at: ISODate };
  /** Admin reopen log (POST /:id/reopen, 2026-11-08): each entry = one rejected → pending, with the
   * original reject reason / triage record that the reopen cleared. */
  reopenHistory?: Array<{ at: ISODate; by: string; note?: string; previousStatus: "rejected"; previousRejectedReason?: string; previousTriage?: RecipeDraft["triage"] }>;
  /** Set when approved via POST /:id/force-approve — near-duplicate + same-dish checks were skipped. */
  forceApproved?: { by: string; note: string; at: ISODate; recipeId: string };
}

/** One cell of the 4 (meal slot) x 10 (DIETARY_FILTERS key) gap matrix. */
// ---------------------------------------------------------------------------
// Fridge stock  (HANDOFF_fridge.md — collection: fridge_stock)
//
// Single-user app, no userId field (same convention as meal_plans/recipe_drafts).
// ---------------------------------------------------------------------------

export type FridgeStockSource = "manual" | "ocr" | "shop-auto" | "photo-scan";

export interface FridgeStockItem {
  _id: ObjectIdHex;
  ingredientName: string;
  canonicalIngredientId: ObjectIdHex | null;
  quantity: number;
  unit: string;
  addedAt: ISODate;
  expiresAt: ISODate;
  expiresAtIsManualOverride: boolean;
  source: FridgeStockSource;
  needsRestock: boolean;
}

export interface GapMatrixCell {
  slot: MealSlot;
  dietary: string;
  count: number;
}

/** Rotation + gap-verification state (collection: recipe_draft_state — single doc). */
export interface RecipeDraftState {
  _id: ObjectIdHex;
  lastCuisineIndex: number;
  lastDietIndex: number;
  gapTargetHistory: Array<{
    date: string;
    targets: GapTarget[];
  }>;
  updatedAt: ISODate;
}

// ---------------------------------------------------------------------------
// Meal suggestions  (HANDOFF_tonight-suggestion.md — GET /api/meal-suggestions)
//
// Instant, single-meal, fridge-aware suggestions. Query-only, never calls AI
// and never writes meal_plans (the caller POSTs to the existing /api/meal-plan
// route itself if the user chooses to add one).
// ---------------------------------------------------------------------------

export interface MealSuggestion {
  recipeId: ObjectIdHex;
  title: string;
  imageUrl: string;
  /** Null only in the (expected-empty) case a >=80%-coverage candidate somehow lacks a cost doc. */
  cost: RecipeListItemCost | null;
  calories: number | null;
  /** Projected from Recipe.nutritionUnavailable — see that field's doc comment. */
  nutritionUnavailable?: boolean;
  /** Sum of expiry-weighted fridge_stock matches (see HANDOFF for the 3/2/1 weighting). */
  fridgeMatchScore: number;
  /** Fridge item names that matched this recipe's ingredients, for the "uses N items expiring soon" UI hint. */
  matchedFridgeItems: string[];
}

export interface MealSuggestionsResponse {
  /** null for matchOnly=1 (any meal type). */
  mealType: MealSlot | null;
  suggestions: MealSuggestion[];
}

// ---------------------------------------------------------------------------
// Favourite recipes  (HANDOFF_meal-planner-plan-v2.md §2.2 — collection: favourite_recipes)
//
// Deliberately independent of Recipe.isFavorite/favoriteCount (unused legacy
// fields on the recipe doc itself) — see handoff for why these aren't reused.
// ---------------------------------------------------------------------------

export interface FavouriteRecipe {
  _id: ObjectIdHex;
  recipeId: ObjectIdHex;
  addedAt: ISODate;
}

// ---------------------------------------------------------------------------
// Shop tab V1  (HANDOFF_shop-tab-v1.md)
// ---------------------------------------------------------------------------

/** One fridge_stock item flagged needsRestock, joined with its cheapest price (if resolvable). */
export interface ShopRestockItem {
  fridgeStockId: ObjectIdHex;
  ingredientName: string;
  quantity: number;
  unit: string;
  cheapest: { store: string; price: number } | null;
  /** Resolved canonical name when known — display-only (stock label), not used for pricing. */
  canonicalName?: string;
  /** True when the canonical is a pantry staple (is_pantry / pantry_staple) — display-only. */
  isPantry?: boolean;
}

/** GET /api/shop/prices-stamp — newest recipe_cost.priceCacheStamp (epoch ms), 0 when none. */
export interface ShopPricesStamp {
  priceCacheStamp: number;
}

/** Manual, non-canonical shopping list item (collection: shopping_list_items) — e.g. toilet roll,
 * not tied to canonical_ingredients, no price match in V1. */
export interface ShoppingListItem {
  _id: ObjectIdHex;
  text: string;
  checked: boolean;
  addedAt: ISODate;
  /** cc_prompt_shopping_list_price_compare.md Part A — resolved canonical_ingredients.canonical_name, null when the text didn't resolve
   * (exact / alias only, no fuzzy). Absent on items saved before Part A until the backfill runs. */
  canonicalName?: string | null;
  /** Part B — GET /api/shopping-list only: every qualified product price for the canonical; null = no canonical / no listing. */
  prices?: ShoppingListItemPrices | null;
  /** 購物清單方案 1 — total amount to buy, in `unit`. null / absent = no amount (manual items, and every item saved before this). */
  quantity?: number | null;
  /** g | ml | pc, or the recipe's raw unit when it didn't convert (e.g. "tbsp"). null / absent = no amount. */
  unit?: string | null;
  /** Which meal-plan entries this line came from and how much each one needs. Present (non-empty) only on items added from a
   * meal plan — those are the only items the swap / delete sync touches. quantity = sum of sources[].qty. */
  sources?: ShoppingListItemSource[];
}

/** One meal-plan entry's share of a shopping-list line. */
export interface ShoppingListItemSource {
  planId: ObjectIdHex;
  entryId: ObjectIdHex;
  qty: number;
}

/** "500 g", "1.5 kg", "250 ml", "1.2 L", "3" (pc), "2 tbsp". "" when there's no amount to show. */
export function formatShoppingQuantity(quantity: number | null | undefined, unit: string | null | undefined): string {
  if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0) return "";
  const trim = (n: number) => String(Math.round(n * 100) / 100);
  if (unit === "g") return quantity >= 1000 ? `${trim(quantity / 1000)} kg` : `${Math.round(quantity)} g`;
  if (unit === "ml") return quantity >= 1000 ? `${trim(quantity / 1000)} L` : `${Math.round(quantity)} ml`;
  if (!unit || unit === "pc") return trim(quantity);
  return `${trim(quantity)} ${unit}`;
}

/** 購物清單方案 1 — POST /api/shopping-list/from-plan: add the ticked ingredients of one meal plan, with amounts. */
export interface ShoppingListFromPlanRequest {
  planId: ObjectIdHex;
  /** The ingredients the user ticked — same shape as the sheet's rows. Matched to recipe_cost lines by canonicalName (else name). */
  ingredients: ShoppingListFromIngredientRequest[];
}

export interface ShoppingListFromPlanResult {
  ingredientName: string;
  /** added = new line(s); merged = amount added to an existing plan line; already_on_list = a manual line with this name exists (left alone). */
  status: "added" | "merged" | "already_on_list";
}

export interface ShoppingListFromPlanResponse {
  results: ShoppingListFromPlanResult[];
  added: number;
  merged: number;
}

/** cc_prompt_shopping_list_price_compare.md Part B — one supermarket product that could satisfy a shopping-list line. */
export interface ShoppingListPriceOption {
  /** Display name: Tesco / Sainsbury's / Asda / Morrisons / Waitrose / Ocado / Iceland / Co-op / Aldi / Lidl. */
  store: string;
  storeKey: string;
  title: string;
  price: number;
  /** "500g", "1kg", "2L", "6 pack", "each", "Stock cube / pot" — null = size not listed (the Shop tab says so). */
  packLabel: string | null;
  /** Price per kg / per litre / each; null when the pack is unknown (never guessed). */
  perUnit: { value: number; unit: "kg" | "L" | "each" } | null;
  /** The pack size was assumed from the canonical's reference pack, not read from this listing's title. */
  packAssumed?: true;
  /** The canonical is priced as a made-up stock cube (stock / broth) — show the stock label. */
  stockLabel?: true;
}

export interface ShoppingListItemPrices {
  /** Every qualified listing (any brand / size / store), best £/unit first; listings without £/unit last by price. */
  options: ShoppingListPriceOption[];
  /** Lowest shelf price among listings with a pack size; the unsized ones only when none has a size. */
  cheapestPack: ShoppingListPriceOption;
  /** Lowest £/unit (null when no option has a £/unit). */
  bestValue: ShoppingListPriceOption | null;
  /** canonical_price_cache metadata.fetched_at */
  stamp: string | null;
}

/** "If you shop at one store" row: cheapest pack of each UNCHECKED item at that store. */
export interface ShoppingListStoreTotal {
  storeKey: string;
  store: string;
  total: number;
  itemsPriced: number;
  itemsTotal: number;
  /** B3: the cheapest store among those with the most items priced (same coverage -> cheaper wins). */
  bestOneStop?: true;
  /** B3: this store prices fewer items than the best-covered store, so its total is not comparable (shown grey). */
  lowCoverage?: true;
}

/** B3 "Mixing stores": the cheapest pack of every UNCHECKED item across all stores, summed. */
export interface ShoppingListMixTotal {
  total: number;
  itemsPriced: number;
  itemsTotal: number;
}

/** GET /api/shopping-list — `data` stays the item array; the one-store totals ride beside it. */
export type ShoppingListResponse = ApiResponse<ShoppingListItem[]> & { storeTotals?: ShoppingListStoreTotal[] };

/**
 * "If you shop at one store": for each store, the cheapest pack of every UNCHECKED item that store stocks, summed.
 * itemsTotal = unchecked items; stores with no priced item are left out; sorted by itemsPriced desc, then total asc.
 * One function for the API (GET /api/shopping-list) and the Shop tab (re-run on every tick / untick).
 */
/** A listing with a size beats one without; otherwise the lower shelf price wins. */
function betterPackOption(o: ShoppingListPriceOption, cur: ShoppingListPriceOption | undefined): boolean {
  if (!cur) return true;
  const oSized = o.packLabel !== null;
  const curSized = cur.packLabel !== null;
  if (oSized !== curSized) return oSized;
  return o.price < cur.price;
}

export function computeShoppingListStoreTotals(items: readonly Pick<ShoppingListItem, "checked" | "prices">[]): ShoppingListStoreTotal[] {
  const open = items.filter((i) => !i.checked);
  const byStore = new Map<string, ShoppingListStoreTotal>();
  for (const item of open) {
    // Per store: the cheapest pack whose size is listed; only when that store has no sized listing for the item, the cheapest unsized one.
    const cheapestAt = new Map<string, ShoppingListPriceOption>();
    const better = betterPackOption;
    for (const o of item.prices?.options ?? []) if (better(o, cheapestAt.get(o.storeKey))) cheapestAt.set(o.storeKey, o);
    for (const [key, o] of cheapestAt) {
      const row = byStore.get(key) ?? { storeKey: key, store: o.store, total: 0, itemsPriced: 0, itemsTotal: open.length };
      row.total += o.price;
      row.itemsPriced += 1;
      byStore.set(key, row);
    }
  }
  const rows: ShoppingListStoreTotal[] = [...byStore.values()]
    .map((r) => ({ ...r, total: Math.round(r.total * 100) / 100 }))
    .sort((a, b) => b.itemsPriced - a.itemsPriced || a.total - b.total);
  // B3: rows are sorted coverage desc then total asc, so the first row is the best one-stop; fewer-covered stores are flagged.
  const maxPriced = rows[0]?.itemsPriced ?? 0;
  rows.forEach((r, idx) => {
    if (idx === 0) r.bestOneStop = true;
    else if (r.itemsPriced < maxPriced) r.lowCoverage = true;
  });
  return rows;
}

/**
 * B3 "Mixing stores": for each UNCHECKED item the cheapest pack across every store (sized first, unsized only when no store lists a
 * size), summed. null when no open item has a price. Same sized-first rule as computeShoppingListStoreTotals.
 */
export function computeShoppingListMix(items: readonly Pick<ShoppingListItem, "checked" | "prices">[]): ShoppingListMixTotal | null {
  const open = items.filter((i) => !i.checked);
  let total = 0;
  let itemsPriced = 0;
  for (const item of open) {
    let best: ShoppingListPriceOption | undefined;
    for (const o of item.prices?.options ?? []) if (betterPackOption(o, best)) best = o;
    if (best) {
      total += best.price;
      itemsPriced += 1;
    }
  }
  return itemsPriced === 0 ? null : { total: Math.round(total * 100) / 100, itemsPriced, itemsTotal: open.length };
}

/** HANDOFF_meal-plan-shopping-list-fridge-merge.md §2 — dedupe an aggregated meal-plan
 * ingredient against fridge_stock before adding to shopping_list_items. */
export interface ShoppingListFromIngredientRequest {
  ingredientName: string;
  canonicalName?: string;
}

// ---------------------------------------------------------------------------
// shop.useitup.uk public affiliate page (HANDOFF_ig-marketing-affiliate-agent-design.md)
// ---------------------------------------------------------------------------

/** One row of the affiliate_products collection — recently-recommended kitchen products, public/read-only. */
export interface AffiliateProduct {
  productName: string;
  category: string;
  asin: string;
  affiliateLink: string;
  imageUrl: string;
  lastUsedAt: ISODate;
}

export type ShoppingListFromIngredientResponse =
  | { merged: true; reason?: "already_on_list" | "in_fridge" }
  | { merged: false; added: true; item: ShoppingListItem };

/** cc_prompt_guest_browse.md Part D2 — POST /api/shopping-list/check: per-ingredient flags the
 * recipe "Add to shopping list" sheet uses for its default ticks. Same order as the request. */
export interface ShoppingListCheckRequest {
  ingredients: ShoppingListFromIngredientRequest[];
  /** 購物清單方案 1 — set by the meal plan's "Create shopping list": a line this plan added only counts as onList when it already
   * covers every entry of the plan that needs the ingredient (so a newly added meal still gets merged in). Manual lines always count. */
  planId?: ObjectIdHex;
}

export interface ShoppingListCheckResult {
  /** Matches fridge_stock (canonical id first, then name) — the same rule as from-ingredient. */
  inFridge: boolean;
  /** Canonical is a pantry staple (canonical_ingredients.pantry_staple / is_pantry). */
  pantry: boolean;
  /** An unchecked shopping-list item already has this text (case / plural normalised). */
  onList: boolean;
  /** Part 0b — the fridge item's own name that matched (shown as "In your fridge (Garlic)"); set only when inFridge. */
  fridgeMatch?: string;
}

export const API_VERSION = "0.1.0" as const;

// ---------------------------------------------------------------------------
// Ingredient text guard  (HANDOFF_recipe-import-french-label-bug-execute.md
// decision 2 — catches the 2026-03-14 open_food_facts bug class: a whole
// product-ingredients-label string comma-split into fake ingredient lines,
// each with quantity:0/unit:''. Deliberately NOT language-based — 2 of the 8
// known-bad recipes were in English, so a French/non-ASCII detector alone
// misses half the class. The "N consecutive quantity=0/unit='' lines" shape
// is what all 8 have in common regardless of language.
//
// Shared (not pipeline-specific) because which future ingestion path will hit
// this is unknown — wired into every current write path that can set
// recipes.isPublic=true or edit a live recipe's ingredients: the Rice draft
// approval flow (adminRecipeDrafts.ts), themealdb_import.cjs, and the admin
// live-recipe editor (adminRecipes.ts).
// ---------------------------------------------------------------------------

export interface IngredientTextGuardLine {
  quantity: number;
  unit: string;
  /** Optional — when present, each line's name is also checked by
   * ingredientNameLooksLikeFragment() (cc_prompt_recipe_import_parser_fragments.md,
   * 2026-09-09). Every existing caller already passes full ingredient objects that
   * have this field, so no call site needs to change to benefit. */
  name?: string;
}

export interface IngredientTextGuardResult {
  suspicious: boolean;
  /** Longest run of consecutive quantity===0 && unit==='' lines found. */
  maxConsecutiveZeroQtyRun: number;
  /** Names that tripped ingredientNameLooksLikeFragment(), if any. */
  fragmentLikeNames: string[];
  reason?: string;
}

/** Trip threshold: >=3 consecutive zero-qty/no-unit lines. The smallest of the
 * 8 known-bad recipes had 9/9 lines trip this; ordinary recipes with the
 * occasional "salt to taste" (quantity 0, unit '') line don't run 3 in a row. */
export const INGREDIENT_TEXT_GUARD_THRESHOLD = 3;

// cc_prompt_recipe_import_parser_fragments.md (2026-09-09) — the LLM-based recipe
// parsers (parseRecipeFromText / extractRecipeFromPhotos) sometimes leak a quantity
// word, a leftover unit abbreviation, or a whole instruction clause into the
// "name" field instead of the real ingredient name. Patterns below were derived
// from and verified against real fragment names already live in canonical_ingredients
// (e.g. "to 5 garlic cloves", "pcs lemon", "you can use regular basil", "i gem
// lettuce") with a live false-positive scan across all 756 canonical_ingredients
// names and 1000+ raw recipe ingredient names — every match found was itself a
// genuine fragment, not a real ingredient name. Deliberately narrow (word-boundary
// "to"/"pcs"/"you", leading lone-letter) rather than broad words like "regular" or
// "optional", which have legitimate uses (e.g. "cola (regular)", "bacon bits
// (optional)").
const QUANTITY_RANGE_LEFTOVER = /\bto\s+\d+\b|\b\d+\s+to\b/i;
const INSTRUCTION_OR_UNIT_LEFTOVER = /\byou\b|\bpcs?\b/i;
const LEADING_LONE_LETTER = /^[a-z]\s+/i;

// cc_prompt_fragment_guard_instruction_text_gap.md (2026-09-09) — a second gap: a whole
// instruction *sentence* leaking into the name field (e.g. "add chicken and stir until it
// melts"), which none of the 3 narrow patterns above catch (no quantity-range/unit-word/
// leading-lone-letter shape — it's a normal-looking multi-word English clause). Heuristic:
// >=5 words AND >=2 distinct instruction verbs from a curated list. Both thresholds are
// needed together — verified against the full corpus (756 canonical_ingredients names +
// 1651 distinct raw recipe/draft ingredient names): a plain word-count-or-single-verb
// version false-positived on real ingredients like "quinoa and brown rice mix" (matches
// "mix" as a verb, but here it's a noun naming a store-bought product) and on garnish
// descriptors like "Fresh Parsley, chopped (for garnish)". Deliberately excludes verbs that
// double as common ingredient nouns (mix, season, spread, top, cook) to avoid that class of
// false positive. Result: 0 false positives across the full corpus. Known trade-off: a
// single-verb long instruction clause (e.g. a hypothetical "sprinkle a little lemon juice on
// the soup") would NOT be caught by this heuristic — none of that shape exists in current
// live data, but it's a real gap, not a guarantee.
const INSTRUCTION_VERBS = [
  "add", "stir", "melt", "melts", "melted", "whisk", "fold", "pour", "sprinkle", "garnish",
  "drain", "simmer", "preheat", "discard", "marinate", "knead", "drizzle", "combine", "toss",
  "blend", "beat", "boil", "chop", "dice", "mince", "slice", "cover", "cool", "chill", "rest",
  "reduce", "remove", "heat",
];
const INSTRUCTION_VERB_RE = new RegExp(`\\b(${INSTRUCTION_VERBS.join("|")})\\b`, "gi");

function looksLikeInstructionSentence(name: string): boolean {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length < 5) return false;
  const verbMatches = name.match(INSTRUCTION_VERB_RE);
  const distinctVerbs = new Set((verbMatches || []).map((v) => v.toLowerCase()));
  return distinctVerbs.size >= 2;
}

export function ingredientNameLooksLikeFragment(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return (
    QUANTITY_RANGE_LEFTOVER.test(trimmed) ||
    INSTRUCTION_OR_UNIT_LEFTOVER.test(trimmed) ||
    LEADING_LONE_LETTER.test(trimmed) ||
    looksLikeInstructionSentence(trimmed)
  );
}

export function ingredientTextGuard(lines: IngredientTextGuardLine[]): IngredientTextGuardResult {
  let maxRun = 0;
  let currentRun = 0;
  for (const line of lines) {
    if (line.quantity === 0 && line.unit === "") {
      currentRun += 1;
      if (currentRun > maxRun) maxRun = currentRun;
    } else {
      currentRun = 0;
    }
  }
  const fragmentLikeNames = lines
    .map((l) => l.name)
    .filter((n): n is string => typeof n === "string" && ingredientNameLooksLikeFragment(n));

  const runSuspicious = maxRun >= INGREDIENT_TEXT_GUARD_THRESHOLD;
  const suspicious = runSuspicious || fragmentLikeNames.length > 0;

  const reasons: string[] = [];
  if (runSuspicious) {
    reasons.push(
      `${maxRun} consecutive ingredient lines with quantity===0 && unit==='' — looks like an unparsed comma-separated ingredients-label blob rather than a real recipe ingredient list.`,
    );
  }
  if (fragmentLikeNames.length > 0) {
    reasons.push(
      `${fragmentLikeNames.length} ingredient name(s) look like leftover quantity/instruction text rather than a real ingredient name: ${fragmentLikeNames.map((n) => `"${n}"`).join(", ")}.`,
    );
  }

  return {
    suspicious,
    maxConsecutiveZeroQtyRun: maxRun,
    fragmentLikeNames,
    reason: reasons.length > 0 ? reasons.join(" ") : undefined,
  };
}

// ---------------------------------------------------------------------------
// Auth / accounts  (collection: users — HANDOFF_auth-subscription-front-page.md
// Milestone 1. One document per Clerk identity; created lazily on first sign-in.)
// ---------------------------------------------------------------------------

export type SubscriptionStatus = "free" | "active" | "cancelled";

export interface UiuUser {
  _id: ObjectIdHex;
  clerkUserId: string;
  email: string;
  createdAt: ISODate;
  subscriptionStatus: SubscriptionStatus;
}

// ---------------------------------------------------------------------------
// Premium / Milestone 3 (Jackie 2026-10-28): £2.99/month or £24.99/year, 7-day reverse
// trial (no card), monthly limits per AI feature. Limits reset on the 1st of each UTC month.
// ---------------------------------------------------------------------------

/** Metered Premium features. `null` limit = Premium-only but not metered (no AI cost). */
export type PremiumFeature =
  | "video_import"
  | "receipt_scan"
  | "coach"
  | "fridge_recipe"
  | "ai_other"
  | "meal_plan_wizard"
  | "barcode";

export const PREMIUM_LIMITS: Record<PremiumFeature, number | null> = {
  video_import: 10,
  receipt_scan: 10,
  coach: 100,
  fridge_recipe: 30,
  ai_other: 100, // meal photo, fridge photo, recipe import link/text/photo
  meal_plan_wizard: null,
  barcode: null,
};

export const PREMIUM_TRIAL_DAYS = 7;

export type PlanKind = "free" | "trial" | "premium";

export interface FeatureUsage {
  used: number;
  limit: number | null;
}

export interface MyPlan {
  plan: PlanKind;
  /** false until Jackie turns PREMIUM_ENFORCE on — then free users are blocked and limits apply. */
  enforced: boolean;
  trialEndsAt: ISODate | null;
  /** End of the paid period (renewal date, or access end after cancelling). */
  premiumUntil: ISODate | null;
  /** true once the Stripe subscription is set to end at the period end (user cancelled; access runs to premiumUntil). */
  cancelAtPeriodEnd?: boolean;
  /** First moment of next UTC month, when usage counts reset. */
  usageResetsAt: ISODate;
  usage: Record<PremiumFeature, FeatureUsage>;
}

// ---------------------------------------------------------------------------
// Meal-type classification — single source of truth for the Recipes page chips/badges (web)
// and the meal-plan generator's slot eligibility (api). Previously hand-copied in both places
// ("kept identical on purpose"); cc_prompt_recipe_data_cleanup.md Part 10 found them drifting.
// ---------------------------------------------------------------------------

export type RecipeMealClass = "breakfast" | "lunch" | "dinner" | "snack" | "dessert" | "appetizer";

/** Display order when a recipe belongs to several classes and no chip is selected. */
export const RECIPE_MEAL_CLASS_PRIORITY: RecipeMealClass[] = [
  "breakfast",
  "lunch",
  "dinner",
  "snack",
  "dessert",
  "appetizer",
];

type MealSlotClass = "breakfast" | "lunch" | "dinner" | "snack";

const MEAL_SLOT_TAGS: Record<string, MealSlotClass[]> = {
  breakfast: ["breakfast"],
  brunch: ["breakfast", "lunch"],
  lunch: ["lunch"],
  dinner: ["dinner"],
  snack: ["snack"],
};

// Deliberately no "broth": some pasta dishes are "with broth". Dessert detection is tag-based
// only (keyword matching produced 35 false positives — HANDOFF_dessert-keyword-savory-fix.md).
const SOUP_KEYWORDS = ["soup", "chowder", "bisque"];

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Word-boundary match; trailing `s?` keeps plurals matching.
function matchesAnyKeyword(text: string, keywords: string[]): boolean {
  return keywords.some((k) => new RegExp(`\\b${escapeRegexLiteral(k)}s?\\b`, "i").test(text));
}

/**
 * Classifies a recipe into meal classes. A recognised `mealType` counts as one more tag
 * (auto-approved recipes carry their category there and no breakfast/lunch/dinner tag);
 * unrecognised values (the field also holds junk such as "healthy"/"trending") are ignored.
 * No recognised slot → dessert=snack, soup=lunch, else lunch+dinner. Soup is never dinner
 * (falls back to lunch if dinner was its only slot); dessert is never lunch/dinner.
 */
export function classifyRecipeMealTypes(recipe: {
  title: string;
  tags: string[];
  mealType?: string;
}): Set<RecipeMealClass> {
  const titleLower = recipe.title.toLowerCase();
  const tagsLower = recipe.tags.map((t) => t.toLowerCase());
  const mealTypeLower = recipe.mealType?.trim().toLowerCase();
  if (mealTypeLower && !tagsLower.includes(mealTypeLower)) tagsLower.push(mealTypeLower);

  const isDessert = tagsLower.includes("dessert");
  const isSoup =
    matchesAnyKeyword(titleLower, SOUP_KEYWORDS) || tagsLower.some((t) => matchesAnyKeyword(t, SOUP_KEYWORDS));

  const slots = new Set<MealSlotClass>();
  for (const tag of tagsLower) {
    const mapped = MEAL_SLOT_TAGS[tag];
    if (mapped) for (const s of mapped) slots.add(s);
  }

  if (slots.size === 0) {
    if (isDessert) slots.add("snack");
    else if (isSoup) slots.add("lunch");
    else {
      slots.add("lunch");
      slots.add("dinner");
    }
  }

  if (isSoup) {
    slots.delete("dinner");
    if (slots.size === 0 && !isDessert) slots.add("lunch");
  }
  if (isDessert) {
    slots.delete("lunch");
    slots.delete("dinner");
  }

  const result = new Set<RecipeMealClass>(slots);
  if (isDessert) result.add("dessert");
  if (tagsLower.includes("appetizer")) result.add("appetizer");
  return result;
}

// ---------------------------------------------------------------------------
// Recipe near-duplicate check (G1 — cc_prompt_recipe_data_cleanup.md Part 11 step 4, Jackie 2026-10-21).
// Same rules as apps/api/scripts/part11_dedupe_dryrun_v3.cjs (the 10-10 clean-up), so new drafts are held to the
// standard the library was cleaned to. Strong: ingredients ≥ 0.7 AND title ≥ 0.5, or same title words AND
// ingredients ≥ 0.5. Medium: title ≥ 0.8 AND ingredients ≥ 0.4; title ≥ 0.5 with ≥ 4 shared title words AND
// ingredients ≥ 0.4; same title words AND ingredients ≥ 0.3.
// ---------------------------------------------------------------------------

const SIM_TITLE_STOP = new Set(["a", "an", "the", "with", "and", "of", "in", "on", "for", "to", "recipe", "style", "easy", "quick", "simple", "homemade", "classic", "best"]);
const SIM_ING_STOP = new Set(["fresh", "chopped", "diced", "sliced", "minced", "ground", "large", "small", "medium", "ripe", "frozen", "dried", "plain", "unsweetened", "optional", "extra", "virgin", "finely", "roughly", "whole", "boneless", "skinless", "raw", "cooked", "of", "a", "the", "or", "and", "to", "taste"]);
const simSing = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

export function recipeTitleTokens(title: string): Set<string> {
  return new Set(
    String(title || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((w) => w && !SIM_TITLE_STOP.has(w))
      .map(simSing),
  );
}

export function recipeIngredientKey(name: string): string {
  const base = String(name || "").toLowerCase().replace(/\(.*?\)/g, " ").split(",")[0] ?? "";
  return base
    .replace(/[^a-z ]+/g, " ")
    .split(" ")
    .filter((w) => w && !SIM_ING_STOP.has(w))
    .map(simSing)
    .sort()
    .join(" ");
}

function simJaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export interface SimilarityRecipe {
  title: string;
  ingredientNames: string[];
}
export interface NearDuplicateMatch {
  title: string;
  /** "same_dish" = the AI same-dish check (apps/api services/sameDish.ts), added 2026-11-06 after 159 renamed
   * duplicates got past the token rules (title/ingredient overlap was only 0.1–0.4 on many of them). */
  rule: "strong" | "medium" | "same_dish";
  titleJaccard: number;
  ingredientJaccard: number;
}

/** Title / ingredient Jaccard between two recipes (same tokenising as findNearDuplicateRecipe). */
export function recipeSimilarityScores(a: SimilarityRecipe, b: SimilarityRecipe): { titleJaccard: number; ingredientJaccard: number } {
  const ai = new Set(a.ingredientNames.map(recipeIngredientKey).filter(Boolean));
  const bi = new Set(b.ingredientNames.map(recipeIngredientKey).filter(Boolean));
  return { titleJaccard: simJaccard(recipeTitleTokens(a.title), recipeTitleTokens(b.title)), ingredientJaccard: simJaccard(ai, bi) };
}

/** The `n` recipes in `existing` most like `candidate` (title + ingredient Jaccard), best first — the shortlist the
 * AI same-dish check looks at. On the 2026-11-06 duplicate set, top 8 contained the real original for 159/159. */
export function rankSimilarRecipes<T extends SimilarityRecipe>(candidate: SimilarityRecipe, existing: T[], n = 8): T[] {
  return existing
    .map((e) => {
      const s = recipeSimilarityScores(candidate, e);
      return { e, score: s.titleJaccard + s.ingredientJaccard };
    })
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, n)
    .map((x) => x.e);
}

/** First recipe in `existing` that `candidate` near-duplicates, or null. */
export function findNearDuplicateRecipe(candidate: SimilarityRecipe, existing: SimilarityRecipe[]): NearDuplicateMatch | null {
  const ct = recipeTitleTokens(candidate.title);
  const ci = new Set(candidate.ingredientNames.map(recipeIngredientKey).filter(Boolean));
  const cKey = [...ct].sort().join(" ");
  for (const e of existing) {
    const et = recipeTitleTokens(e.title);
    const ei = new Set(e.ingredientNames.map(recipeIngredientKey).filter(Boolean));
    const tj = simJaccard(ct, et);
    const ij = simJaccard(ci, ei);
    const keyEq = cKey !== "" && cKey === [...et].sort().join(" ");
    let shared = 0;
    for (const x of ct) if (et.has(x)) shared++;
    const strong = (ij >= 0.7 && tj >= 0.5) || (keyEq && ij >= 0.5);
    const medium = (tj >= 0.8 && ij >= 0.4) || (tj >= 0.5 && shared >= 4 && ij >= 0.4) || (keyEq && ij >= 0.3);
    if (strong || medium) return { title: e.title, rule: strong ? "strong" : "medium", titleJaccard: +tj.toFixed(2), ingredientJaccard: +ij.toFixed(2) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Recipe steps normalizer (shared by api + web)
// ---------------------------------------------------------------------------

export { normalizeRecipeSteps } from "./recipeSteps.js";

export { KEY_SUBSCRIPTION_INFO, PREMIUM_PERKS } from "./subscription.js";
