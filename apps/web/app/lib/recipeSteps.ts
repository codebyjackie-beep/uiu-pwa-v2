/**
 * Defensive read of `recipe.steps` for rendering (objects → text, junk dropped, non-array → []).
 * The one implementation lives in `@uiu/shared` (`normalizeRecipeSteps`, same rules as the API);
 * this alias keeps the existing web imports working.
 */
export { normalizeRecipeSteps as normalizeSteps } from "@uiu/shared";
