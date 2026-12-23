// Binary assets (PWA PNGs, storefront hero/generic photos) are stored
// base64-encoded in scripts/*-assets.json so the repository snapshot stays
// text-only; this restores the exact files into public/ before every
// build/dev run. Regenerate pwa-assets.json after running
// scripts/generate-pwa-assets.py if the artwork changes.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let restored = 0;
for (const name of ["pwa-assets.json", "store-assets.json"]) {
  const file = join(root, "scripts", name);
  if (!existsSync(file)) continue;
  const assets = JSON.parse(readFileSync(file, "utf8"));
  for (const [relativePath, base64] of Object.entries(assets)) {
    const target = join(root, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, Buffer.from(base64, "base64"));
    restored++;
  }
}
console.log(`Binary assets restored: ${restored} files`);
