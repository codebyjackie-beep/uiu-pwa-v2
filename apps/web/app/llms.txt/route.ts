// llms.txt (https://llmstxt.org): a short, public description of the site for AI crawlers.
// Before this route, /llms.txt had no handler and returned HTTP 500 (see safeAuth in layout.tsx).
// Public information only — the same facts the signed-out pages already show. Stable URLs only:
// recipe and hub pages come and go, so they are left to the sitemap.
export const dynamic = "force-static";

const BODY = `# UseItUp

> UseItUp is a UK web app (PWA) for home cooks: track what is in your fridge, use food before it goes off, plan meals and build one shopping list with UK supermarket prices. Every recipe shows its cost per serving.

Free to try, no sign-up needed: guests can browse recipes and use the fridge, meal planner and shopping list.

## Main pages

- [How it works](https://useitup.uk/how-it-works): what the app does, with screenshots of the fridge, meal plan, recipes and shopping list.
- [Recipes](https://useitup.uk/recipes): public recipes, each with ingredients, steps and an estimated cost per serving at UK supermarkets.

## Full page list

- [Sitemap](https://useitup.uk/sitemap.xml): every public recipe page, plus recipe collections by main ingredient and by price per serving.

## Optional

- [Privacy policy](https://useitup.uk/privacy)
- [Terms of use](https://useitup.uk/terms)
`;

export function GET(): Response {
  return new Response(BODY, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}
