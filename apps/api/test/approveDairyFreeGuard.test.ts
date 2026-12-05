/**
 * Dairy-free tag guard on the draft approve path (approveRecipeDraft -> public `recipes`).
 * Admin approve, auto-triage and force-approve all go through approveRecipeDraft.
 * No network, no DB: Db is a tiny in-memory fake (force + imageUrl skip the AI / Pexels calls). Run with:
 *   npx tsx apps/api/test/approveDairyFreeGuard.test.ts
 */
import type { Db } from "mongodb";
import { approveRecipeDraft, approvedDraftTags } from "../src/services/recipeDraftApproval";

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

const DRAFT_ID = "6a9d0fad645acffa58a800a1";
const FORCE = { by: "test", note: "n", at: "2026-12-05T00:00:00.000Z" };

/** Fake Db: returns `draft`, records the doc inserted into `recipes`, captures console.log lines. */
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
  title: "Test Bake",
  description: "Quick.",
  ingredients: names.map((name) => ({ name, quantity: 100, unit: "g" })),
  steps: ["Mix.", "Bake."],
  tags,
  servings: 2,
  prepTimeMinutes: 5,
  cookTimeMinutes: 20,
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

// --- Full approve path (fake Db) ---
{
  const r = await approve(draft(["dinner", "dairy-free", "Dairy Free"], ["flour", "Unsalted Butter"]));
  eq("approve dairy: inserted", r.result, { insertedId: "x" });
  eq("approve dairy: dairy-free tags removed in recipe doc", r.doc?.tags, ["dinner"]);
  eq(
    "approve dairy: removal logged with draft id + matched names",
    r.logs.filter((l) => l.includes("dairy-free tag removed")),
    [`[uiu-api] dairy-free tag removed: ${JSON.stringify({ draftId: DRAFT_ID, matched: ["Unsalted Butter"] })}`],
  );
}
{
  const r = await approve(draft(["dairy-free", "lunch"], ["rice", "olive oil"]));
  eq("approve no dairy: tag kept", r.doc?.tags, ["dairy-free", "lunch"]);
  eq("approve no dairy: nothing logged", r.logs.filter((l) => l.includes("dairy-free tag removed")), []);
}
{
  const r = await approve(draft(["dairy-free"], ["coconut milk", "rice"]));
  eq("approve coconut milk: tag removed (false strip is OK, same as #80)", r.doc?.tags, []);
}
{
  const r = await approve(draft(["dairy-free", 3, null, "vegan"], ["cream"]));
  eq("approve non-string tags: dropped, no throw", r.doc?.tags, ["vegan"]);
}
{
  const r = await approve(draft(undefined, ["butter"]));
  eq("approve missing tags: [] and no throw", [r.result, r.doc?.tags], [{ insertedId: "x" }, []]);
}

// --- approvedDraftTags (pure) on messy old-draft data ---
eq("pure: dairy strips", approvedDraftTags(["dairy-free", "dinner"], [{ name: "Parmesan" }]), { tags: ["dinner"], stripped: true, matched: ["Parmesan"] });
eq("pure: no dairy keeps", approvedDraftTags(["dairy-free"], [{ name: "rice" }]), { tags: ["dairy-free"], stripped: false, matched: [] });
eq(
  "pure: missing / non-string names don't throw, real dairy still found",
  approvedDraftTags(["dairy-free", 7], [null, {}, { name: 5 }, { name: "Butter" }]),
  { tags: [], stripped: true, matched: ["Butter"] },
);
eq("pure: only bad names -> tag kept", approvedDraftTags(["dairy-free"], [null, { name: undefined }]).tags, ["dairy-free"]);
eq("pure: tags not an array -> []", approvedDraftTags("dairy-free", [{ name: "milk" }]).tags, []);
eq("pure: ingredients not an array -> tags kept", approvedDraftTags(["dairy-free"], undefined).tags, ["dairy-free"]);
{
  const ingredients = [{ name: 5 }, { name: "cream" }];
  approvedDraftTags(["dairy-free"], ingredients);
  eq("pure: stored ingredients not altered", ingredients, [{ name: 5 }, { name: "cream" }]);
}

console.log(`approveDairyFreeGuard: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
