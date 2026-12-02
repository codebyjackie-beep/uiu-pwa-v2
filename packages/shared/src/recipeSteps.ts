/**
 * Recipe `steps` normalizer — the one implementation used by both apps/api and apps/web.
 *
 * `Recipe.steps` is typed `string[]`, but the drafting model sometimes returns objects instead.
 * Shapes seen in recipe_drafts (2026-08/09):
 *   {name, quantity, unit: "step"}            — step text in `name`
 *   {name: "Preheat", text: "..."}            — `name` is a short label, text in `text`
 *   {name: "step 1", quantity, unit, instruction: "..."}
 *   {step: "..."}
 * One of these reached a public recipe and made its page throw (React can't render an object).
 *
 * Rules: string → trimmed; object → first non-empty string of text / instruction / step /
 * description / name (the long-text keys win over `name`, which is often only a label);
 * finite number → String(); anything else (null, arrays, objects with no text) dropped.
 * Empty results are dropped. Order is kept. A non-array input gives [].
 */
const STEP_TEXT_KEYS = ["text", "instruction", "step", "description", "name"] as const;

function stepToString(step: unknown): string {
  if (typeof step === "string") return step.trim();
  if (typeof step === "number" && Number.isFinite(step)) return String(step);
  if (step && typeof step === "object" && !Array.isArray(step)) {
    const obj = step as Record<string, unknown>;
    for (const key of STEP_TEXT_KEYS) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return "";
}

export function normalizeRecipeSteps(steps: unknown): string[] {
  if (!Array.isArray(steps)) return [];
  return steps.map(stepToString).filter((s) => s.length > 0);
}
