// PWA PNG assets are stored base64-encoded in scripts/pwa-assets.json so the
// repository snapshot stays text-only; this restores the exact PNG files
// into public/ before every build/dev run. Regenerate the JSON after
// running scripts/generate-pwa-assets.py if the artwork changes.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const assets = JSON.parse(readFileSync(join(root, "scripts/pwa-assets.json"), "utf8"));
for (const [relativePath, base64] of Object.entries(assets)) {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, Buffer.from(base64, "base64"));
}
console.log(`PWA assets restored: ${Object.keys(assets).length} files`);
