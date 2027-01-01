/**
 * Regression tests for the two live Firefox MV3 bugs:
 *
 *  1. Host permission patterns must never carry a port. Firefox rejects
 *     `http://127.0.0.1:4774/*` in chrome.permissions.contains/request, which
 *     surfaced as "Host permission was denied" on Settings save. Settings save
 *     now deduplicates port-less patterns and requests them in one batch.
 *  2. The "Bridge rejected extension origin" banner must not crush text or
 *     clip the long Environment=BPA_ALLOWED_EXTENSION_ID=<uuid> line in a
 *     narrow Firefox sidebar (260px-420px).
 *
 * The extension pages are browser-only modules (they touch `chrome.*` at import
 * time), so each test extracts the real function declarations from the shipped
 * source and evaluates them with stubbed globals.
 *
 * Usage: node --test scripts/test-mv3-live-fixes.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BRIDGE_TOKEN_KEY,
  DEFAULTS,
  isLoopbackUrl,
  isPlaintextRemoteUrl,
  normalizeOllamaNumCtx,
  normalizeT3Url,
  sameOrigin,
  toHostPermissionPattern,
} from "../lib/config.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(REPO_ROOT, relativePath), "utf8");

const OPTIONS = readSource("options.js");
const SIDEPANEL = readSource("sidepanel.js");
const SIDEPANEL_CSS = readSource("sidepanel.css");
const SIDEPANEL_HTML = readSource("sidepanel.html");
const BACKGROUND = readSource("background.js");

const EXT_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const PORTED_ORIGIN_RE = /^https?:\/\/[^/]*:\d+\/\*$/;

// ---------------------------------------------------------------------------
// Source extraction helpers (same approach as the other extension tests)
// ---------------------------------------------------------------------------

function extractFunction(source, name) {
  const declaration = `function ${name}(`;
  let start = source.indexOf(declaration);
  assert.ok(start >= 0, `expected to find function ${name} in source`);
  if (source.slice(Math.max(0, start - 6), start) === "async ") start -= 6;
  const signatureEnd = source.indexOf(") {", start);
  assert.ok(signatureEnd >= 0, `expected to find the body of ${name}`);
  return source.slice(start, matchBlock(source, source.indexOf("{", signatureEnd)) + 1);
}

function matchBlock(source, from) {
  let depth = 0;
  let inString = "";
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = from; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (char === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === inString) inString = "";
      continue;
    }
    if (char === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      inString = char;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error("unbalanced block in source");
}

function loadFunctions(source, names, scope = {}) {
  const declarations = names.map((name) => extractFunction(source, name));
  const keys = Object.keys(scope);
  const factory = new Function(
    ...keys,
    `"use strict";\n${declarations.join("\n\n")}\nreturn { ${names.join(", ")} };`,
  );
  return factory(...keys.map((key) => scope[key]));
}

function cssRule(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `expected CSS rule ${selector}`);
  return match[1];
}

// ---------------------------------------------------------------------------
// 1. Port-less host permission patterns
// ---------------------------------------------------------------------------

describe("toHostPermissionPattern strips ports and rejects unusable URLs", () => {
  const cases = [
    ["http://127.0.0.1:4774", "http://127.0.0.1/*"],
    ["http://127.0.0.1:4774/", "http://127.0.0.1/*"],
    ["http://localhost:3773/foo", "http://localhost/*"],
    ["http://[::1]:4774", "http://[::1]/*"],
    ["http://[::1]:4774/page?x=1#y", "http://[::1]/*"],
    ["https://api.example.test:8443/v1", "https://api.example.test/*"],
    ["http://127.0.0.1", "http://127.0.0.1/*"],
    ["https://Example.COM:8443/path", "https://example.com/*"],
  ];
  for (const [input, expected] of cases) {
    it(`${input} -> ${expected}`, () => {
      assert.equal(toHostPermissionPattern(input), expected);
    });
  }

  it("rejects non-http(s) schemes, invalid URLs, and wildcard hosts", () => {
    for (const input of [
      "file:///etc/passwd",
      "moz-extension://1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d/page.html",
      "about:blank",
      "ftp://127.0.0.1:21/",
      "chrome://settings",
      "http://*.example.com/x",
      "https://*/*",
      "not a url",
      "",
      "   ",
      undefined,
      null,
      42,
    ]) {
      assert.equal(toHostPermissionPattern(input), "", `expected rejection for ${String(input)}`);
    }
  });
});

describe("options saveSettings deduplicates and batches host permissions", () => {
  function makeStatusEl() {
    return { textContent: "", kind: "" };
  }

  function makeHarness({ urls = {}, contains, request } = {}) {
    const containsCalls = [];
    const requestCalls = [];
    const syncWrites = [];
    const localWrites = [];
    const ui = {
      status: makeStatusEl(),
      bridgeUrl: { value: urls.bridgeUrl ?? "http://127.0.0.1:4773", focus() {} },
      t3Url: { value: urls.t3Url ?? "http://127.0.0.1:3773" },
      ollamaUrl: { value: urls.ollamaUrl ?? "http://127.0.0.1:11434" },
      llamaCppUrl: { value: urls.llamaCppUrl ?? "http://127.0.0.1:8080" },
      opencodeServeUrl: { value: urls.opencodeServeUrl ?? "http://127.0.0.1:4096" },
      tagTemplate: { value: DEFAULTS.tagTemplate },
      ollamaNumCtx: { value: "16384" },
      autoSync: { checked: true },
      allowRemoteEmbedCookies: { checked: false },
      includePageContext: { checked: false },
      persistChatHistory: { checked: true },
      conciseMode: { checked: true },
      reasoningEffort: { value: DEFAULTS.reasoningEffort },
      bridgeToken: { value: "" },
    };
    const chrome = {
      runtime: { id: EXT_ID, getURL: (p = "") => `moz-extension://${EXT_ID}/${p}` },
      permissions: {
        contains: async (opts) => {
          containsCalls.push(opts);
          return contains ? await contains(opts) : true;
        },
        request: async (opts) => {
          requestCalls.push(opts);
          return request ? await request(opts) : true;
        },
      },
      storage: {
        local: {
          set: async (patch) => {
            localWrites.push(patch);
          },
          remove: async () => {},
          setAccessLevel: async () => {},
          getAccessLevel: async () => "TRUSTED_CONTEXTS",
        },
        sync: {
          set: async (patch) => {
            syncWrites.push(patch);
          },
          get: async () => ({}),
        },
      },
    };
    const { onSave } = loadFunctions(
      OPTIONS,
      ["ensureSecretsStorageAccess", "writeSecretsLocal", "ensureOriginPermissions", "onSave"],
      {
        chrome,
        ui,
        toHostPermissionPattern,
        isLoopbackUrl,
        settings: { ...DEFAULTS },
        savedBridgeUrl: DEFAULTS.bridgeUrl,
        bridgeToken: "",
        confirmOriginChange: () => true,
        normalizeT3Url,
        normalizeOllamaNumCtx,
        isPlaintextRemoteUrl,
        sameOrigin,
        hydrateForm: () => {},
        scanAndAutoConfigure: async () => {},
        setStatus: (el, message, kind = "success") => {
          el.textContent = message;
          el.kind = kind;
        },
        DEFAULTS,
        BRIDGE_TOKEN_KEY,
        LAST_SESSION_KEY: "lastChatSession",
      },
    );
    return { onSave, ui, containsCalls, requestCalls, syncWrites, localWrites };
  }

  it("collapses five 127.0.0.1:<port> endpoints into one port-less check and one batch request", async () => {
    const harness = makeHarness({ contains: () => false, request: () => true });
    await harness.onSave({ preventDefault() {} });

    assert.deepEqual(harness.containsCalls, [{ origins: ["http://127.0.0.1/*"] }]);
    assert.deepEqual(harness.requestCalls, [{ origins: ["http://127.0.0.1/*"] }]);
    for (const origin of [...harness.containsCalls, ...harness.requestCalls].flatMap((c) => c.origins)) {
      assert.ok(!PORTED_ORIGIN_RE.test(origin), `must not ask Firefox for ported pattern ${origin}`);
    }
    assert.equal(harness.ui.status.kind, "success");
    assert.equal(harness.ui.status.textContent, "Settings saved.");
    assert.equal(harness.syncWrites.length, 1);
  });

  it("skips the permission prompt when the deduplicated pattern is already granted", async () => {
    const harness = makeHarness({ contains: () => true });
    await harness.onSave({ preventDefault() {} });

    assert.deepEqual(harness.containsCalls, [{ origins: ["http://127.0.0.1/*"] }]);
    assert.equal(harness.requestCalls.length, 0, "already-granted pattern must not re-prompt");
    assert.equal(harness.ui.status.kind, "success");
    assert.equal(harness.syncWrites.length, 1);
  });

  it("requests only the missing pattern in one batch for mixed hosts", async () => {
    const harness = makeHarness({
      urls: {
        bridgeUrl: "http://127.0.0.1:4773",
        t3Url: "http://localhost:3773",
        ollamaUrl: "http://127.0.0.1:11434",
        llamaCppUrl: "http://127.0.0.1:8080",
        opencodeServeUrl: "http://127.0.0.1:4096",
      },
      contains: (opts) => opts.origins[0] === "http://127.0.0.1/*",
      request: () => true,
    });
    await harness.onSave({ preventDefault() {} });

    assert.deepEqual(harness.containsCalls, [
      { origins: ["http://127.0.0.1/*"] },
      { origins: ["http://localhost/*"] },
    ]);
    assert.deepEqual(harness.requestCalls, [{ origins: ["http://localhost/*"] }]);
    assert.equal(harness.ui.status.kind, "success");
  });

  it("fails cleanly when the user denies, naming the exact pattern and grant button", async () => {
    const harness = makeHarness({ contains: () => false, request: () => false });
    await harness.onSave({ preventDefault() {} });

    assert.equal(harness.syncWrites.length, 0, "settings must not be saved");
    assert.equal(harness.localWrites.length, 0, "secrets must not be saved");
    assert.equal(harness.ui.status.kind, "error");
    assert.match(harness.ui.status.textContent, /http:\/\/127\.0\.0\.1\/\*/);
    assert.match(harness.ui.status.textContent, /not saved/i);
    assert.match(harness.ui.status.textContent, /Grant local bridge access/);
    assert.ok(!harness.ui.status.textContent.includes(":4773"));
    assert.deepEqual(harness.requestCalls, [{ origins: ["http://127.0.0.1/*"] }]);
  });

  it("fails cleanly when permissions.request throws instead of swallowing a ported-pattern error", async () => {
    const harness = makeHarness({
      contains: () => false,
      request: () => {
        throw new Error("Type error for parameter permissions (Error processing origins.0: Invalid host permission pattern)");
      },
    });
    await harness.onSave({ preventDefault() {} });

    assert.equal(harness.syncWrites.length, 0);
    assert.equal(harness.ui.status.kind, "error");
    assert.match(harness.ui.status.textContent, /http:\/\/127\.0\.0\.1\/\*/);
    assert.match(harness.ui.status.textContent, /not saved/i);
    assert.ok(!harness.ui.status.textContent.includes(":4773"));
    assert.deepEqual(harness.requestCalls, [{ origins: ["http://127.0.0.1/*"] }]);
  });
});

describe("sidepanel.js permission prompts strip ports", () => {
  function load({ contains = () => false, request = () => true } = {}) {
    const checked = [];
    const requests = [];
    const chrome = {
      permissions: {
        contains: async (opts) => {
          checked.push(opts);
          return await contains(opts);
        },
        request: async (opts) => {
          requests.push(opts);
          return await request(opts);
        },
      },
    };
    const fns = loadFunctions(
      SIDEPANEL,
      ["requestOriginPermission", "ensureScreenshotCapturePermission", "ensureTabHostPermission"],
      { chrome, toHostPermissionPattern },
    );
    return { ...fns, checked, requests };
  }

  it("asks for the port-less origin when screenshotting a host:port tab", async () => {
    const { ensureScreenshotCapturePermission, checked, requests } = load();
    assert.equal(await ensureScreenshotCapturePermission("http://127.0.0.1:4774/page"), true);
    assert.deepEqual(checked, [{ origins: ["http://127.0.0.1/*"] }]);
    assert.deepEqual(requests, [{ origins: ["http://127.0.0.1/*"] }]);
  });

  it("asks for the port-less IPv6 origin when gating tab access", async () => {
    const { ensureTabHostPermission, requests } = load();
    assert.equal(await ensureTabHostPermission("http://[::1]:4774/x"), true);
    assert.deepEqual(requests, [{ origins: ["http://[::1]/*"] }]);
  });

  it("keeps runtime sources port-free except the DNR urlFilter and embed matches", () => {
    assert.ok(OPTIONS.includes("toHostPermissionPattern"));
    assert.ok(SIDEPANEL.includes("toHostPermissionPattern"));
    assert.ok(!OPTIONS.includes("parsed.origin}/*"), "options.js must not build ported match patterns");
    assert.ok(!SIDEPANEL.includes("parsed.origin}/*"), "sidepanel.js must not build ported match patterns");
    assert.ok(BACKGROUND.includes("urlFilter: `|${parsed.origin}/`"), "DNR urlFilter stays exact-origin");
    assert.ok(
      BACKGROUND.includes("const matchPattern = `${parsed.protocol}//${parsed.hostname}/*`;"),
      "embed content-script match pattern stays port-less",
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Narrow-sidebar responsive bridge banner
// ---------------------------------------------------------------------------

describe("Bridge rejected extension origin banner wraps cleanly in narrow sidebars", () => {
  it("renders the Environment=... line in a wrapping <code class=\"bridge-banner-env\"> block", () => {
    const created = [];
    const document = {
      createElement(tag) {
        const el = { tagName: tag.toUpperCase(), className: "", textContent: "" };
        created.push(el);
        return el;
      },
    };
    const appended = [];
    const detail = {
      textContent: "",
      append(...nodes) {
        appended.push(...nodes);
      },
    };
    const { renderBridgeOriginRejectedDetail } = loadFunctions(
      SIDEPANEL,
      ["renderBridgeOriginRejectedDetail"],
      { document },
    );
    const envLine = `Environment=BPA_ALLOWED_EXTENSION_ID=${EXT_ID}`;
    renderBridgeOriginRejectedDetail(detail, envLine);

    assert.equal(detail.textContent, "Add ");
    assert.equal(created.length, 1);
    assert.equal(created[0].tagName, "CODE");
    assert.equal(created[0].className, "bridge-banner-env");
    assert.equal(created[0].textContent, envLine);
    assert.deepEqual(appended, [created[0], " to the bridge service and restart it."]);
    assert.ok(SIDEPANEL.includes("renderBridgeOriginRejectedDetail(ui.bridgeBannerDetail, envLine)"));
    assert.doesNotMatch(SIDEPANEL, /bridgeBannerDetail\.textContent = `Add \$\{envLine\}/);
  });

  it("stacks and wraps both .bridge-banner siblings at 260px-420px", () => {
    assert.match(SIDEPANEL_HTML, /class="bridge-banner" id="permissionBanner"/);
    assert.match(SIDEPANEL_HTML, /class="bridge-banner" id="bridgeBanner"/);

    const banner = cssRule(SIDEPANEL_CSS, ".bridge-banner");
    assert.match(banner, /flex-wrap:\s*wrap/);
    assert.match(banner, /min-width:\s*0/);
    assert.match(banner, /max-width:\s*100%/);

    const text = cssRule(SIDEPANEL_CSS, ".bridge-banner-text");
    assert.match(text, /flex-direction:\s*column/);
    assert.match(text, /min-width:\s*0/);
    assert.match(text, /max-width:\s*100%/);

    const span = cssRule(SIDEPANEL_CSS, ".bridge-banner-text span");
    assert.match(span, /min-width:\s*0/);
    assert.match(span, /overflow-wrap:\s*anywhere/);

    const envCode = cssRule(SIDEPANEL_CSS, ".bridge-banner-text code.bridge-banner-env");
    assert.match(envCode, /display:\s*inline-block/);
    assert.match(envCode, /max-width:\s*100%/);
    assert.match(envCode, /overflow-wrap:\s*anywhere/);

    const actions = cssRule(SIDEPANEL_CSS, ".bridge-banner-actions");
    assert.match(actions, /flex-wrap:\s*wrap/);
    assert.match(actions, /min-width:\s*0/);
    assert.match(actions, /max-width:\s*100%/);
  });
});
