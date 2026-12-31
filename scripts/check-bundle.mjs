#!/usr/bin/env node
// Fails when a page's first-load JavaScript (gzipped) passes its limit.
// Run after `pnpm build:app`.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const APP = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../app",
);
const STATS = path.join(APP, ".next/diagnostics/route-bundle-stats.json");

// First match wins, in KB.
const LIMITS = [
  ["/[projectId]", 900],
  ["/[orgId]", 780],
  ["/dashboard", 700],
  ["", 540],
];

if (!fs.existsSync(STATS)) {
  console.error("No build found. Run `pnpm build:app` first.");
  process.exit(1);
}

const sizes = new Map();
const gzipSize = (chunk) => {
  if (!sizes.has(chunk)) {
    const file = fs.readFileSync(path.join(APP, chunk));
    sizes.set(chunk, zlib.gzipSync(file).length);
  }
  return sizes.get(chunk);
};

const rows = JSON.parse(fs.readFileSync(STATS, "utf8"))
  .map(({ route, firstLoadChunkPaths }) => ({
    route,
    kb: Math.round(
      firstLoadChunkPaths.reduce((sum, chunk) => sum + gzipSize(chunk), 0) /
        1000,
    ),
    limit: LIMITS.find(([part]) => route.includes(part))[1],
  }))
  .sort((a, b) => b.kb - a.kb);

console.table(rows);

const over = rows.filter(({ kb, limit }) => kb > limit);
if (over.length) {
  console.error(
    `Over the limit: ${over.map(({ route }) => route).join(", ")}. ` +
      "Load heavy components with next/dynamic, or raise the limit on purpose.",
  );
  process.exit(1);
}
