#!/usr/bin/env node
// Keeps code blocks in the docs identical to the typechecked example files.
//
// In a Markdown file, a block between
//   <!-- example:start examples/adding-a-device/src/minimal-adapter.ts -->
//   <!-- example:end -->
// is replaced with that file's content in a fenced code block.
//
//   node scripts/sync-doc-examples.mjs           rewrite the docs
//   node scripts/sync-doc-examples.mjs --check   exit 1 if any doc is out of date
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const docs = ["README.md", ...readdirSync(join(root, "docs")).filter((f) => f.endsWith(".md")).map((f) => join("docs", f))];
const block = /<!-- example:start (\S+) -->\n[\s\S]*?<!-- example:end -->/g;
const fence = { ".ts": "ts", ".mjs": "js", ".js": "js", ".json": "json" };

let stale = 0;
let synced = 0;
for (const doc of docs) {
  const path = join(root, doc);
  const before = readFileSync(path, "utf8");
  const after = before.replace(block, (_match, file) => {
    synced++;
    const code = readFileSync(join(root, file), "utf8").replace(/\n+$/, "");
    return `<!-- example:start ${file} -->\n\`\`\`${fence[extname(file)] ?? ""}\n${code}\n\`\`\`\n<!-- example:end -->`;
  });
  if (after === before) continue;
  stale++;
  if (check) console.error(`${relative(root, path)} is out of date with its example files. Run: pnpm docs:examples`);
  else writeFileSync(path, after);
}
if (synced === 0) {
  console.error("No <!-- example:start … --> blocks found in the docs.");
  process.exit(1);
}
if (check && stale > 0) process.exit(1);
console.log(check ? `Doc examples are up to date (${synced} blocks).` : `Synced ${synced} example blocks; ${stale} doc(s) rewritten.`);
