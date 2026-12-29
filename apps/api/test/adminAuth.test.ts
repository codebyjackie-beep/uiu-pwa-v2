/**
 * Admin gate regression test — standalone assertion script (no vitest/jest in this repo; same
 * style as src/routes/shoppingList.fridgeMatch.test.ts; kept outside src/ so the Worker tsconfig never sees Node APIs). Run with:
 *   1. cd apps/api && npx wrangler dev --port 8787 --var ADMIN_TOKEN:test-admin-token
 *   2. npx tsx apps/api/test/adminAuth.test.ts            (API_TEST_URL / ADMIN_TEST_TOKEN to override)
 * It talks to the real Worker over HTTP because the bundle imports Worker-only assets (.ttf, .wasm)
 * that plain Node can't load. Never point it at production with the real token.
 *
 * Reads every /api/admin/* route straight from the source (index.ts inline routes + the admin
 * sub-routers + routes/admin.ts once it exists) and fires each one at the real Worker app with
 * no token and with a wrong token. Every one must return 401 before any handler code runs.
 * A newly added admin route is picked up automatically — that is the point of the test.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isAdminToken } from "../src/adminAuth";

const here = join(dirname(fileURLToPath(import.meta.url)), "../src");
let failures = 0;
function check(name: string, cond: boolean, detail = "") {
  if (!cond) {
    failures++;
    console.error(`FAIL ${name} ${detail}`);
  }
}

// --- isAdminToken unit cases ---
check("exact match", isAdminToken("s3cret", "s3cret"));
check("missing token", !isAdminToken(undefined, "s3cret"));
check("empty token", !isAdminToken("", "s3cret"));
check("unset secret", !isAdminToken("s3cret", undefined));
check("unset secret + empty", !isAdminToken("", ""));
check("wrong token", !isAdminToken("s3creT", "s3cret"));
check("prefix", !isAdminToken("s3cre", "s3cret"));
check("longer", !isAdminToken("s3cret!", "s3cret"));

// --- collect every admin route from source ---
type Route = { method: string; path: string };
const routes: Route[] = [];
const verb = "(get|post|put|patch|delete)";
const src = (f: string) => readFileSync(join(here, f), "utf8");

for (const f of ["index.ts", "routes/admin.ts"]) {
  if (!existsSync(join(here, f))) continue;
  const prefix = f === "index.ts" ? "" : "/api/admin";
  const re = new RegExp(String.raw`^(?:app|adminRouter)\.${verb}\("([^"]+)"`, "gm");
  for (const m of src(f).matchAll(re)) {
    const path = prefix + m[2];
    if (path.startsWith("/api/admin")) routes.push({ method: m[1].toUpperCase(), path });
  }
}
const mounts: Array<[string, string]> = [
  ["routes/adminRecipeDrafts.ts", "/api/admin/recipe-drafts"],
  ["routes/adminRecipes.ts", "/api/admin/recipes"],
  ["routes/adminIgDrafts.ts", "/api/admin/ig-drafts"],
  ["routes/adminIgPublish.ts", "/api/admin/ig-publish"],
  ["routes/adminIgMedia.ts", "/api/admin/ig-media"],
];
// Every admin sub-router mounted in index.ts must be listed above, or its routes are silently never tested.
for (const m of src("index.ts").matchAll(/^app\.route\("(\/api\/admin\/[^"]+)"/gm)) {
  check(`mount ${m[1]} is covered`, mounts.some(([, base]) => base === m[1]), "add it to `mounts`");
}
for (const [f, base] of mounts) {
  const re = new RegExp(String.raw`^\w+Router\.${verb}\("([^"]+)"`, "gm");
  for (const m of src(f).matchAll(re)) routes.push({ method: m[1].toUpperCase(), path: base + (m[2] === "/" ? "" : m[2]) });
}

const EXPECTED_ROUTES = 82; // bump when you add/remove an admin route; guards against the regexes above silently missing some
check("route count", routes.length === EXPECTED_ROUTES, `found ${routes.length}, expected ${EXPECTED_ROUTES}`);

// --- fire each route at the real app (wrangler dev) ---
const BASE = (process.env.API_TEST_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const TOKEN = process.env.ADMIN_TEST_TOKEN ?? "test-admin-token";
// A route that is NOT gated runs its handler and hangs on the (absent) DB — treat a timeout as a failure.
const call = (path: string, init?: RequestInit) =>
  fetch(BASE + path, { ...init, signal: AbortSignal.timeout(5000) }).catch(() => new Response(null, { status: 599 }));

// Without this, a missing server shows up as ~160 misleading "got 599" auth failures.
const up = await call("/health");
if (up.status !== 200) {
  console.error(`No API server at ${BASE} (GET /health got ${up.status}). Start it first:`);
  console.error("  cd apps/api && npx wrangler dev --port 8787 --var ADMIN_TOKEN:test-admin-token");
  process.exit(1);
}

for (const r of routes) {
  const path = r.path.replace(/:(\w+)/g, "000000000000000000000000");
  for (const [label, headers] of [
    ["no token", {}],
    ["wrong token", { "X-Admin-Token": "nope" }],
  ] as const) {
    const res = await call(path, { method: r.method, headers });
    const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
    check(`${r.method} ${r.path} (${label})`, res.status === 401 && body?.error?.code === "unauthorized", `got ${res.status}`);
  }
}

// --- the gate must not leak onto public routes ---
const health = await call("/health");
check("GET /health stays public", health.status === 200, `got ${health.status}`);
const version = await call("/api/version");
check("GET /api/version stays public", version.status === 200, `got ${version.status}`);

// --- a valid token gets past the gate (handler runs; with no DB it may 4xx/5xx, but never 401) ---
// --- a valid token reaches the handler: every GET admin route must exist and pass the gate (no 401).
// A handler's own 404 ("No such queued post" for the dummy id) is fine; only app.notFound's "No route for ..." is a missing route.
// GET only, so nothing writes or sends; with no DB the handler may 4xx/5xx/time out — that's fine here.
for (const r of routes.filter((x) => x.method === "GET")) {
  const res = await call(r.path.replace(/:(\w+)/g, "000000000000000000000000"), { headers: { "X-Admin-Token": TOKEN } });
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  const noRoute = res.status === 404 && (body?.error?.message ?? "No route for").startsWith("No route for");
  check(`GET ${r.path} (valid token)`, res.status !== 401 && !noRoute, `got ${res.status}`);
}

console.log(`${routes.length} admin routes × 2 unauth cases checked`);
if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("all admin auth checks passed");
