/**
 * Diet-tag guard on the admin PATCH of a live recipe (guardedPatchTags). Pure function: no network, no DB.
 *   npx tsx apps/api/test/adminPatchTagGuard.test.ts
 */
import { guardedPatchTags } from "../src/routes/adminRecipes";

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

const ing = (...names: string[]) => names.map((name) => ({ name, quantity: 1, unit: "" }));
const stored = { tags: ["dairy-free", "vegetarian", "quick"], ingredients: ing("rice", "onion") };

eq("unrelated field leaves tags alone", guardedPatchTags({}, { tags: ["dairy-free"], ingredients: ing("milk") }), null);
eq("adding milk strips dairy-free", guardedPatchTags({ ingredients: ing("rice", "whole milk") }, stored), ["vegetarian", "quick"]);
eq("adding chicken strips vegetarian", guardedPatchTags({ ingredients: ing("chicken thighs") }, stored), ["dairy-free", "quick"]);
eq("both at once", guardedPatchTags({ ingredients: ing("butter", "bacon") }, stored), ["quick"]);
eq("new tag checked against stored ingredients", guardedPatchTags({ tags: ["vegan", "quick"] }, { tags: [], ingredients: ing("beef mince") }), ["quick"]);
eq("patched ingredients replace stored ones", guardedPatchTags({ ingredients: ing("oat drink") }, { tags: ["dairy-free"], ingredients: ing("milk") }), null);
eq("safe edit returns null", guardedPatchTags({ ingredients: ing("rice", "peas") }, stored), null);
eq("messy data does not throw", guardedPatchTags({ ingredients: [null, {}, { name: 3 }] }, { tags: [1, "vegan"] }), null);
eq("non-array tags ignored", guardedPatchTags({ tags: "vegan" }, stored), null);
eq("missing stored tags", guardedPatchTags({ ingredients: ing("milk") }, {}), null);

// The admin form re-sends tags + ingredients on a title-only save.
const coconut = { tags: ["dairy-free", "quick"], ingredients: ing("coconut milk", "rice") };
eq("unchanged resend leaves tags alone", guardedPatchTags({ tags: ["quick", "dairy-free"], ingredients: ing("rice", "coconut milk") }, coconut), null);
eq("changed ingredients still checked", guardedPatchTags({ tags: coconut.tags, ingredients: ing("coconut milk", "rice", "peas") }, coconut), ["quick"]);

console.log(`${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
