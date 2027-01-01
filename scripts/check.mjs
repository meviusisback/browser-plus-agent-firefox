/**
 * Syntax and consistency checks for the repository.
 *
 *  - node --check on every JS file
 *  - JSON.parse on every JSON file
 *  - every local asset referenced by the HTML pages exists
 *  - manifest files referenced by the extension exist
 *
 * Usage: node scripts/check.mjs
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", "node_modules", "dist"]);
const JS_FILES = [];
const JSON_FILES = [];
const HTML_FILES = [];

walk(ROOT);

let failures = 0;

// --- JS syntax -------------------------------------------------------------
for (const file of JS_FILES) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) {
    failures += 1;
    console.error(`✗ JS syntax: ${rel(file)}\n${result.stderr}`);
  }
}

// --- JSON syntax -----------------------------------------------------------
for (const file of JSON_FILES) {
  try {
    JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    failures += 1;
    console.error(`✗ JSON: ${rel(file)}: ${error.message}`);
  }
}

// --- HTML local references -------------------------------------------------
for (const file of HTML_FILES) {
  const html = readFileSync(file, "utf8");
  const base = dirname(file);
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const ref = match[1];
    if (/^(https?:|data:|#|\/\/)/.test(ref)) continue;
    if (!existsSync(resolve(base, ref))) {
      failures += 1;
      console.error(`✗ HTML reference: ${rel(file)} -> ${ref} (missing)`);
    }
  }
}

// --- Manifest files --------------------------------------------------------
const manifest = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8"));
const manifestRefs = [
  ...(Array.isArray(manifest.background?.scripts) ? manifest.background.scripts : []),
  manifest.sidebar_action?.default_panel,
  manifest.options_ui?.page,
  ...(manifest.content_scripts ?? []).flatMap((entry) => entry.js ?? []),
  ...(manifest.declarative_net_request?.rule_resources ?? []).map((entry) => entry.path),
  ...Object.values(manifest.icons ?? {}),
  ...Object.values(manifest.action?.default_icon ?? {}),
  ...Object.values(manifest.sidebar_action?.default_icon ?? {}),
].filter(Boolean);

// --- Firefox MV3 manifest invariants ---------------------------------------
const manifestErrors = [];
if (manifest.manifest_version !== 3) manifestErrors.push("manifest_version must be 3");
if (manifest.browser_specific_settings?.gecko?.id !== "browse-plus-agent@meviusisback.github.io") {
  manifestErrors.push("browser_specific_settings.gecko.id must be browse-plus-agent@meviusisback.github.io");
}
if (manifest.browser_specific_settings?.gecko?.strict_min_version !== "140.0") {
  manifestErrors.push(
    'browser_specific_settings.gecko.strict_min_version must be "140.0" (Firefox 140+ required for data_collection_permissions)',
  );
}
const dataCollectionPermissions = manifest.browser_specific_settings?.gecko?.data_collection_permissions;
if (
  !dataCollectionPermissions ||
  typeof dataCollectionPermissions !== "object" ||
  Array.isArray(dataCollectionPermissions) ||
  !Array.isArray(dataCollectionPermissions.required) ||
  dataCollectionPermissions.required.length !== 1 ||
  dataCollectionPermissions.required[0] !== "none" ||
  (dataCollectionPermissions.optional !== undefined &&
    (!Array.isArray(dataCollectionPermissions.optional) || dataCollectionPermissions.optional.length > 0))
) {
  manifestErrors.push(
    'browser_specific_settings.gecko.data_collection_permissions must declare {"required":["none"]} with no optional data collection',
  );
}
if (!Array.isArray(manifest.background?.scripts) || !manifest.background.scripts.includes("background.js")) {
  manifestErrors.push("background.scripts must include background.js");
}
if (manifest.background?.service_worker) manifestErrors.push("background.service_worker is Chromium-only");
if (manifest.side_panel) manifestErrors.push("side_panel is Chromium-only; use sidebar_action");
if (manifest.minimum_chrome_version) manifestErrors.push("minimum_chrome_version is Chromium-only");
if (manifest.sidebar_action?.default_panel !== "sidepanel.html") {
  manifestErrors.push("sidebar_action.default_panel must be sidepanel.html");
}
if ((manifest.permissions ?? []).includes("sidePanel")) manifestErrors.push("sidePanel permission is Chromium-only");
if ((manifest.content_scripts ?? []).length > 0) {
  manifestErrors.push("content_scripts must stay empty (dynamic per-origin embed registration only)");
}
if (!manifest.options_ui?.page) manifestErrors.push("options_ui.page is required");
if (!manifest.commands?.["capture-screenshot"] || !manifest.commands?.["focus-sidebar"]) {
  manifestErrors.push("commands capture-screenshot and focus-sidebar are required");
}
for (const error of manifestErrors) {
  failures += 1;
  console.error(`✗ Firefox MV3 manifest: ${error}`);
}

// --- Strictly Firefox-only runtime code ------------------------------------
const runtimeFiles = [
  "background.js",
  "content.js",
  "sidepanel.js",
  "sidepanel.html",
  "sidepanel.css",
  "options.js",
  "options.html",
  "options.css",
  "manifest.json",
  ...JS_FILES.map(rel).filter(
    (name) =>
      (name.startsWith("lib/") || name.startsWith("bridge/")) &&
      (name.endsWith(".js") || name.endsWith(".mjs")),
  ),
];
const forbiddenRuntimePatterns = [
  { label: "sidePanel", re: /sidePanel/ },
  { label: "ancestorOrigins", re: /ancestorOrigins/ },
  { label: "lib/ardia.js", re: /lib\/ardia\.js/ },
  { label: "/api/ardia", re: /\/api\/ardia/ },
  { label: "chrome-extension://", re: /chrome-extension:\/\// },
];
for (const relativePath of runtimeFiles) {
  const absolutePath = join(ROOT, relativePath);
  if (!existsSync(absolutePath)) continue;
  const content = readFileSync(absolutePath, "utf8");
  for (const { label, re } of forbiddenRuntimePatterns) {
    if (re.test(content)) {
      failures += 1;
      console.error(`✗ Forbidden runtime reference in ${relativePath}: ${label}`);
    }
  }
}

for (const ref of manifestRefs) {
  if (!existsSync(join(ROOT, ref))) {
    failures += 1;
    console.error(`✗ manifest reference missing: ${ref}`);
  }
}

// --- Icons present? --------------------------------------------------------
for (const size of [16, 48, 128]) {
  if (!existsSync(join(ROOT, "icons", `icon${size}.png`))) {
    console.warn(`! icons/icon${size}.png missing - run "npm run icons"`);
  }
}

// --- Verify any existing dist/*.zip matches current source tree (L2) -------
const distDir = join(ROOT, "dist");
if (existsSync(distDir)) {
  const packages = readdirSync(distDir).filter((f) => f.endsWith(".zip") || f.endsWith(".xpi"));
  for (const zipName of packages) {
    const zipPath = join(distDir, zipName);
    try {
      const archived = readZipEntries(readFileSync(zipPath));
      for (const critical of ["manifest.json", "rules.json", "background.js", "content.js", "sidepanel.js", "options.js"]) {
        const srcBuf = readFileSync(join(ROOT, critical));
        const arcBuf = archived.get(critical);
        if (!arcBuf) {
          failures += 1;
          console.error(`✗ dist/${zipName} is missing ${critical} (run "npm run package" or delete stale archive)`);
        } else if (!srcBuf.equals(arcBuf)) {
          failures += 1;
          console.error(`✗ dist/${zipName} has stale ${critical} (run "npm run package" or delete stale archive)`);
        }
      }
      const rulesArc = archived.get("rules.json");
      if (rulesArc && rulesArc.toString("utf8").includes("modifyHeaders")) {
        failures += 1;
        console.error(`✗ dist/${zipName} rules.json contains static modifyHeaders rule`);
      }
    } catch (error) {
      failures += 1;
      console.error(`✗ dist/${zipName} could not be verified: ${error.message}`);
    }
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}

console.log(
  `All checks passed (${JS_FILES.length} JS, ${JSON_FILES.length} JSON, ${HTML_FILES.length} HTML).`,
);

// ---------------------------------------------------------------------------

function walk(directory) {
  for (const entry of readdirSync(directory)) {
    if (SKIP_DIRS.has(entry)) continue;
    const absolute = join(directory, entry);
    if (statSync(absolute).isDirectory()) {
      walk(absolute);
      continue;
    }
    if (entry.endsWith(".js") || entry.endsWith(".mjs")) JS_FILES.push(absolute);
    else if (entry.endsWith(".json")) JSON_FILES.push(absolute);
    else if (entry.endsWith(".html")) HTML_FILES.push(absolute);
  }
}

function rel(absolute) {
  return relative(ROOT, absolute);
}

/** Minimal ZIP reader for verifying dist/*.zip against source files. */
function readZipEntries(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("Not a valid ZIP archive");

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  let pos = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  for (let i = 0; i < entryCount; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error("Corrupt ZIP central directory");
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    entries.set(name, data);
  }
  return entries;
}
