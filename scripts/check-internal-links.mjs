// SEO rule: internal links must point at the canonical URL, which always ends in a slash.
// A link without one costs a 301 hop and splits signals between two URLs.
// Runs after astro build and checks every href in dist/.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const hits = [];
const HREF = /href=["'](\/[^"'#?\s]*)/g;
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith(".html")) {
      const html = readFileSync(p, "utf8");
      for (const m of html.matchAll(HREF)) {
        const url = m[1];
        if (url.endsWith("/")) continue;
        if (/\.[a-z0-9]+$/i.test(url)) continue; // files: /logo.png, /sitemap-index.xml
        hits.push(`${p}: ${url}`);
      }
    }
  }
}
walk("dist");

if (hits.length) {
  console.error("\nBuild blocked: internal links must end in a trailing slash.\n");
  [...new Set(hits)].slice(0, 50).forEach((h) => console.error("  " + h));
  process.exit(1);
}
console.log("Link check passed: all internal links end in a slash.");
