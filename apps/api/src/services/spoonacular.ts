/**
 * Spoonacular (via RapidAPI) complexSearch — server-side idea fetch for the
 * daily recipe draft cron (Worker-side version of the local-only
 * tools/recipe_ideas/spoonacular_browse.cjs script). number=1-40 requests/day
 * cap on the Basic tier; the daily cron uses at most ~40 requests (20 ideas +
 * dedup retries), same ToS-driven "use once, never persist raw response"
 * rule as the local tool.
 */
export interface SpoonacularEnv {
  RAPIDAPI_KEY: string;
  RAPIDAPI_HOST: string;
}

export interface SpoonacularIdea {
  title: string;
  cuisines: string[];
  diets: string[];
  summary: string;
}

function stripHtml(s: string): string {
  return (s || "").replace(/<[^>]*>/g, "").trim();
}

export interface SpoonacularQuery {
  query: string;
  diet?: string;
  /** complexSearch `intolerances` (documented values, e.g. "dairy"); same call, no extra request. */
  intolerances?: string;
  cuisine?: string;
  number?: number;
  offset?: number;
}

/** complexSearch `diet` values from Spoonacular's documented "Diet Definitions" list (lower case). */
const SPOONACULAR_DIETS = new Set([
  "gluten free", "ketogenic", "vegetarian", "lacto-vegetarian", "ovo-vegetarian", "vegan",
  "pescetarian", "paleo", "primal", "low fodmap", "whole30",
]);
const DIET_ALIASES: Record<string, string> = { keto: "ketogenic", pescatarian: "pescetarian" };

/**
 * Maps our diet / dietary words to a documented Spoonacular `diet` value, or undefined when there
 * is none (e.g. "dairy free", "high protein", "balanced", "low fat", "budget", "quick"). Callers
 * keep the word in the free-text query; only the `diet` filter is left out.
 */
export function toSpoonacularDiet(diet: string | undefined): string | undefined {
  if (!diet) return undefined;
  const key = diet.toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ").trim();
  const mapped = DIET_ALIASES[key] ?? key;
  if (SPOONACULAR_DIETS.has(mapped)) return mapped;
  const hyphenated = mapped.replace(/ /g, "-"); // lacto-vegetarian / ovo-vegetarian
  return SPOONACULAR_DIETS.has(hyphenated) ? hyphenated : undefined;
}

/** Documented complexSearch `intolerances` value for our diet words: "dairy free" -> "dairy"; otherwise undefined. */
export function toSpoonacularIntolerances(diet: string | undefined): string | undefined {
  if (!diet) return undefined;
  const key = diet.toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ").trim();
  return key === "dairy free" ? "dairy" : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Raw response is used once and discarded by the caller — this function itself
 * holds nothing after returning. Retries once on 429 (RapidAPI free-tier
 * per-second throttling, observed live 2026-07-31 — distinct from the 40/day
 * quota) after a short backoff, since the daily cron fires ~20 of these in a
 * tight loop.
 */
export async function fetchSpoonacularIdeas(env: SpoonacularEnv, q: SpoonacularQuery): Promise<SpoonacularIdea[]> {
  const url = new URL(`https://${env.RAPIDAPI_HOST}/recipes/complexSearch`);
  url.searchParams.set("query", q.query);
  if (q.diet) url.searchParams.set("diet", q.diet);
  if (q.intolerances) url.searchParams.set("intolerances", q.intolerances);
  if (q.cuisine) url.searchParams.set("cuisine", q.cuisine);
  url.searchParams.set("number", String(q.number ?? 5));
  if (q.offset) url.searchParams.set("offset", String(q.offset));
  url.searchParams.set("addRecipeInformation", "true");

  const headers = {
    "X-RapidAPI-Key": env.RAPIDAPI_KEY,
    "X-RapidAPI-Host": env.RAPIDAPI_HOST,
  };

  let res = await fetch(url, { headers });
  if (res.status === 429) {
    await sleep(1500);
    res = await fetch(url, { headers });
  }
  if (!res.ok) {
    throw new Error(`Spoonacular request failed: ${res.status} ${res.statusText}`);
  }
  const json = (await res.json()) as { results?: Array<Record<string, unknown>> };
  const results = json.results ?? [];
  return results.map((r) => ({
    title: String((r as Record<string, unknown>).title ?? ""),
    cuisines: Array.isArray((r as Record<string, unknown>).cuisines) ? ((r as Record<string, unknown>).cuisines as string[]) : [],
    diets: Array.isArray((r as Record<string, unknown>).diets) ? ((r as Record<string, unknown>).diets as string[]) : [],
    summary: stripHtml(String((r as Record<string, unknown>).summary ?? "")),
  }));
}
