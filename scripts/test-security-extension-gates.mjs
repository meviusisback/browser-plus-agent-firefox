/**
 * Security regression tests for the extension-side gates:
 *
 *  L7 - secrets are never persisted into chrome.storage.local unless
 *       TRUSTED_CONTEXTS access has been enforced (fail closed).
 *  L6 - the side panel only reacts to runtime messages from this extension
 *       (background service worker / extension pages) or, for the embed
 *       content-script status channel, from the configured T3 origin.
 *  I4 - background privileged + embed-content sender validation has direct
 *       regression coverage, so deleting the guard cannot pass green.
 *  L3 - the options page aborts a save (leaving stored settings untouched)
 *       when the host permission for a configured endpoint is denied.
 *
 * The extension pages are browser-only modules (they touch `chrome.*` at import
 * time), so each test extracts the real function declarations from the shipped
 * source and evaluates them with stubbed chrome globals. The code under test is
 * always the code that ships.
 *
 * Usage: node --test scripts/test-security-extension-gates.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  API_KEYS_KEY,
  BRIDGE_TOKEN_KEY,
  DEFAULTS,
  USER_PROFILE_KEY,
  formatTag,
  isLoopbackUrl,
  isPlaintextRemoteUrl,
  normalizeOllamaNumCtx,
  normalizeT3Url,
  sameOrigin,
  toHostPermissionPattern,
} from "../lib/config.js";
import { PENDING_SCREENSHOT_KEY } from "../lib/screenshot.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(REPO_ROOT, relativePath), "utf8");

const BACKGROUND = readSource("background.js");
const SIDEPANEL = readSource("sidepanel.js");
const OPTIONS = readSource("options.js");

const EXT_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const EXT_PREFIX = `moz-extension://${EXT_ID}/`;
const T3_ORIGIN = "http://127.0.0.1:3773";
const COOKIE_BACKUP_KEY = "upgradedT3Cookies";

// ---------------------------------------------------------------------------
// Source extraction helpers
// ---------------------------------------------------------------------------

/** Extract a whole function declaration (signature + body) by name. */
function extractFunction(source, name) {
  const declaration = `function ${name}(`;
  let start = source.indexOf(declaration);
  assert.ok(start >= 0, `expected to find function ${name} in source`);
  if (source.slice(Math.max(0, start - 6), start) === "async ") start -= 6;
  const signatureEnd = source.indexOf(") {", start);
  assert.ok(signatureEnd >= 0, `expected to find the body of ${name}`);
  return source.slice(start, matchBlock(source, source.indexOf("{", signatureEnd)) + 1);
}

/** Extract a block starting at the `{` at/after `from`, by brace matching. */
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

/**
 * Evaluate the named function declarations from `source` in one scope, so they
 * can call each other, and with `scope` injected as their globals.
 */
function loadFunctions(source, names, scope = {}) {
  const declarations = names.map((name) => extractFunction(source, name));
  const keys = Object.keys(scope);
  const factory = new Function(
    ...keys,
    `"use strict";\n${declarations.join("\n\n")}\nreturn { ${names.join(", ")} };`,
  );
  return factory(...keys.map((key) => scope[key]));
}

/** A chrome.storage.local stub that records writes. */
function makeStorageStub(overrides = {}) {
  const writes = [];
  const removals = [];
  const area = {
    set: async (patch) => {
      writes.push(patch);
    },
    remove: async (key) => {
      removals.push(key);
    },
    setAccessLevel: async () => {},
    getAccessLevel: async () => "TRUSTED_CONTEXTS",
    ...overrides,
  };
  return { area, writes, removals };
}

function makeStatusEl() {
  const el = { textContent: "", kind: "", classList: { toggle() {} } };
  return el;
}

/** Minimal chrome stub for the options page. */
function makeOptionsChrome({ local, permissions, syncWrites = [], localWrites = [] } = {}) {
  return {
    runtime: { id: EXT_ID, getURL: (p = "") => `${EXT_PREFIX}${p}` },
    storage: {
      local: local || {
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
    permissions: permissions || {
      contains: async () => true,
      request: async () => true,
    },
  };
}

// ---------------------------------------------------------------------------
// L7 - secrets are only written when TRUSTED_CONTEXTS access is enforced
// ---------------------------------------------------------------------------

describe("L7 options page refuses to persist secrets when storage access cannot be locked", () => {
  const load = (chrome) =>
    loadFunctions(OPTIONS, ["ensureSecretsStorageAccess", "writeSecretsLocal"], {
      chrome,
    });

  it("writes secrets when TRUSTED_CONTEXTS access is enforced", async () => {
    const { area, writes } = makeStorageStub();
    const { writeSecretsLocal } = load(makeOptionsChrome({ local: area }));

    const result = await writeSecretsLocal({ [API_KEYS_KEY]: { "openai-api": "sk-live-123" } });

    assert.equal(result.ok, true, result.error);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][API_KEYS_KEY]["openai-api"], "sk-live-123");
  });

  it("never writes secrets when setAccessLevel rejects", async () => {
    const { area, writes } = makeStorageStub({
      setAccessLevel: async () => {
        throw new Error("Access level not allowed for storage.local.");
      },
    });
    const { writeSecretsLocal } = load(makeOptionsChrome({ local: area }));

    const result = await writeSecretsLocal({ [BRIDGE_TOKEN_KEY]: "bridge-token-abc" });

    assert.equal(result.ok, false);
    assert.match(result.error, /trusted|access level|permission/i);
    assert.equal(writes.length, 0, "secrets must not reach storage.local");
  });

  it("writes secrets when setAccessLevel is unavailable (Gecko relies on zero static content_scripts)", async () => {
    const { area, writes } = makeStorageStub({ setAccessLevel: undefined });
    const { writeSecretsLocal } = load(makeOptionsChrome({ local: area }));

    const result = await writeSecretsLocal({ [USER_PROFILE_KEY]: { email: "user@example.com" } });

    assert.equal(result.ok, true, result.error);
    assert.equal(writes.length, 1);
  });
});

describe("L7 background records a failed storage access lock instead of ignoring it", () => {
  const load = (chrome) => loadFunctions(BACKGROUND, ["checkTrustedStorageAccess"], { chrome });

  it("reports ok when the access level is enforced", async () => {
    const { area } = makeStorageStub();
    const { checkTrustedStorageAccess } = load(makeOptionsChrome({ local: area }));

    const state = await checkTrustedStorageAccess();
    assert.equal(state.ok, true, state.error);
  });

  it("reports the failure reason instead of swallowing it", async () => {
    const { area } = makeStorageStub({
      setAccessLevel: async () => {
        throw new Error("Nope.");
      },
    });
    const { checkTrustedStorageAccess } = load(makeOptionsChrome({ local: area }));

    const state = await checkTrustedStorageAccess();
    assert.equal(state.ok, false);
    assert.match(state.error, /Nope\./);
  });

  it("refuses to persist the cookie backup while the lock is not enforced", async () => {
    const { area, writes } = makeStorageStub();
    const { setSavedCookieOriginals } = loadFunctions(BACKGROUND, ["setSavedCookieOriginals"], {
      chrome: makeOptionsChrome({ local: area }),
      UPGRADED_COOKIES_KEY: COOKIE_BACKUP_KEY,
      ensureSecretsStorageAccess: async () => ({ ok: false, error: "Access level could not be set." }),
    });

    const saved = await setSavedCookieOriginals({ "127.0.0.1|sid": { name: "sid" } });

    assert.equal(saved, false);
    assert.equal(writes.length, 0);
  });

  it("persists the cookie backup once the lock is enforced", async () => {
    const { area, writes } = makeStorageStub();
    const { setSavedCookieOriginals } = loadFunctions(BACKGROUND, ["setSavedCookieOriginals"], {
      chrome: makeOptionsChrome({ local: area }),
      UPGRADED_COOKIES_KEY: COOKIE_BACKUP_KEY,
      ensureSecretsStorageAccess: async () => ({ ok: true, error: "" }),
    });

    const saved = await setSavedCookieOriginals({ "127.0.0.1|sid": { name: "sid" } });

    assert.equal(saved, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][COOKIE_BACKUP_KEY]["127.0.0.1|sid"].name, "sid");
  });

  it("still allows clearing a stale backup when the lock failed", async () => {
    const { area, writes, removals } = makeStorageStub();
    const { setSavedCookieOriginals } = loadFunctions(BACKGROUND, ["setSavedCookieOriginals"], {
      chrome: makeOptionsChrome({ local: area }),
      UPGRADED_COOKIES_KEY: COOKIE_BACKUP_KEY,
      ensureSecretsStorageAccess: async () => ({ ok: false, error: "Access level could not be set." }),
    });

    const saved = await setSavedCookieOriginals({});

    assert.equal(saved, true);
    assert.equal(writes.length, 0);
    assert.deepEqual(removals, [COOKIE_BACKUP_KEY]);
  });
});

describe("L7 options page surfaces the failure and skips the write on save", () => {
  function loadSave({ local }) {
    const keysStatus = makeStatusEl();
    const writes = [];
    const chrome = makeOptionsChrome({
      local: {
        ...local,
        set: async (patch) => {
          writes.push(patch);
        },
      },
    });
    const functions = loadFunctions(
      OPTIONS,
      [
        "ensureSecretsStorageAccess",
        "writeSecretsLocal",
        "onSaveApiKeys",
        "confirmOriginChange",
      ],
      {
        chrome,
        ui: {
          openaiBaseUrl: { value: "https://api.example.test/v1" },
          openaiKey: { value: "sk-live-123" },
          anthropicKey: { value: "" },
          geminiKey: { value: "" },
          keysStatus,
        },
        apiKeys: {},
        settings: { ...DEFAULTS },
        savedOpenAiBaseUrl: "",
        ensureOriginPermission: async () => true,
        setStatus: (el, message, kind = "success") => {
          el.textContent = message;
          el.kind = kind;
        },
        hydrateForm: () => {},
        scanAndAutoConfigure: async () => {},
        normalizeT3Url,
        isPlaintextRemoteUrl,
        sameOrigin,
        window: { confirm: () => true },
        DEFAULTS,
        API_KEYS_KEY,
      },
    );
    return { ...functions, keysStatus, writes };
  }

  it("shows a clear error and stores nothing when the access level cannot be locked", async () => {
    const result = loadSave({
      local: {
        setAccessLevel: async () => {
          throw new Error("Access level not allowed.");
        },
        getAccessLevel: async () => "TRUSTED_CONTEXTS",
      },
    });

    assert.equal(typeof result.onSaveApiKeys, "function");

    await result.onSaveApiKeys();

    assert.equal(result.writes.length, 0, "API keys must not be persisted");
    assert.equal(result.keysStatus.kind, "error");
    assert.match(result.keysStatus.textContent, /not saved|access level/i);
  });

  it("stores the keys when the access level is locked", async () => {
    const result = loadSave({
      local: {
        setAccessLevel: async () => {},
        getAccessLevel: async () => "TRUSTED_CONTEXTS",
      },
    });

    await result.onSaveApiKeys();

    assert.equal(result.writes.length, 1);
    assert.equal(result.writes[0][API_KEYS_KEY]["openai-api"], "sk-live-123");
  });
});

// ---------------------------------------------------------------------------
// L6 - side panel validates the sender of every runtime message
// ---------------------------------------------------------------------------

function makeSidePanelHarness(settings = {}) {
  const calls = { captured: [], toasts: [], renders: 0, overlayRemovals: [] };
  const state = {
    settings: { ...DEFAULTS, mode: "native", ...settings },
    activeTab: null,
    attachTab: false,
  };
  const chrome = makeOptionsChrome();
  const functions = loadFunctions(
    SIDEPANEL,
    [
      "extensionOrigin",
      "senderOrigin",
      "configuredT3Origin",
      "isTrustedExtensionPage",
      "isTrustedEmbedContentSender",
      "onRuntimeMessage",
    ],
    {
      chrome,
      state,
      DEFAULTS,
      SELF_EXT_PREFIX: EXT_PREFIX,
      overlayStorageArea: {
        remove: async (key) => {
          calls.overlayRemovals.push(key);
        },
      },
      PENDING_SCREENSHOT_KEY,
      handleCapturedScreenshotPayload: (payload) => {
        calls.captured.push(payload);
      },
      renderTabContext: () => {
        calls.renders += 1;
      },
      renderBrowsePill: () => {},
      flashDot: () => {},
      toast: (message, isError = false) => {
        calls.toasts.push({ message, isError });
      },
    },
  );
  return { ...functions, state, calls };
}

describe("L6 side panel accepts messages from the extension's own contexts", () => {
  it("accepts the background service worker sender (no tab, no url)", () => {
    const { onRuntimeMessage, state } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "ACTIVE_TAB_CHANGED", tab: { tabId: 7, url: "https://example.test/" } },
      { id: EXT_ID },
    );

    assert.deepEqual(state.activeTab, { tabId: 7, url: "https://example.test/" });
  });

  it("accepts an extension page sender with a moz-extension URL", () => {
    const { onRuntimeMessage, state } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "ACTIVE_TAB_CHANGED", tab: { tabId: 8, url: "https://example.test/b" } },
      { id: EXT_ID, url: `${EXT_PREFIX}sidepanel.html`, origin: `moz-extension://${EXT_ID}` },
    );

    assert.equal(state.activeTab.tabId, 8);
  });

  it("accepts the captured-screenshot message from the background worker", () => {
    const { onRuntimeMessage, calls } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "SCREENSHOT_CAPTURED", payload: { id: "shot-1" } },
      { id: EXT_ID, url: `${EXT_PREFIX}background.js` },
    );

    assert.deepEqual(calls.captured, [{ id: "shot-1" }]);
    assert.deepEqual(calls.overlayRemovals, [PENDING_SCREENSHOT_KEY]);
  });

  it("accepts CONTENT_INJECT_STATUS from the configured T3 embed origin", () => {
    const origin = new URL(DEFAULTS.t3Url).origin;
    const { onRuntimeMessage, calls } = makeSidePanelHarness({ mode: "embed" });

    onRuntimeMessage(
      { type: "CONTENT_INJECT_STATUS", ok: true, reason: "manual" },
      {
        id: EXT_ID,
        url: `${origin}/chat/1`,
        origin,
        tab: { id: 3, url: `${origin}/chat/1` },
      },
    );

    assert.equal(calls.toasts.length, 1);
    assert.match(calls.toasts[0].message, /inserted/i);
  });
});

describe("L6 side panel ignores forged runtime messages", () => {
  it("ignores a message from a foreign extension id", () => {
    const { onRuntimeMessage, state, calls } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "ACTIVE_TAB_CHANGED", tab: { tabId: 99, url: "https://evil.example/" } },
      { id: "someotherextensionidhere", url: `chrome-extension://someotherextensionidhere/x.html` },
    );

    assert.equal(state.activeTab, null, "forged tab state must not be applied");
    assert.equal(calls.renders, 0);
  });

  it("ignores a content-script sender that reuses our extension id", () => {
    const { onRuntimeMessage, state, calls } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "ACTIVE_TAB_CHANGED", tab: { tabId: 42, url: "https://evil.example/" } },
      {
        id: EXT_ID,
        url: "https://evil.example/",
        origin: "https://evil.example",
        tab: { id: 12, url: "https://evil.example/" },
      },
    );

    assert.equal(state.activeTab, null);
    assert.equal(calls.renders, 0);
  });

  it("ignores a forged screenshot message and does not clear the pending capture", () => {
    const { onRuntimeMessage, calls } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "SCREENSHOT_CAPTURED", payload: { id: "forged" } },
      { id: EXT_ID, url: "https://evil.example/", origin: "https://evil.example", tab: { id: 1 } },
    );

    assert.deepEqual(calls.captured, []);
    assert.deepEqual(calls.overlayRemovals, [], "a forged message must not mutate session storage");
  });

  it("ignores a message with no sender at all", () => {
    const { onRuntimeMessage, state } = makeSidePanelHarness();

    onRuntimeMessage({ type: "ACTIVE_TAB_CHANGED", tab: { tabId: 5 } }, undefined);

    assert.equal(state.activeTab, null);
  });

  it("ignores CONTENT_INJECT_STATUS from a page that is not the configured T3 origin", () => {
    const { onRuntimeMessage, calls } = makeSidePanelHarness({ mode: "embed" });

    for (const sender of [
      { id: EXT_ID, url: "https://evil.example/", origin: "https://evil.example", tab: { id: 4 } },
      { id: EXT_ID, url: "https://t3.evil.example/", origin: "https://t3.evil.example", tab: { id: 4 } },
      { id: "someotherextensionidhere", url: `${new URL(DEFAULTS.t3Url).origin}/x` },
    ]) {
      onRuntimeMessage({ type: "CONTENT_INJECT_STATUS", ok: true, reason: "manual" }, sender);
    }

    assert.deepEqual(calls.toasts, []);
  });

  it("ignores CONTENT_INJECT_STATUS when embed mode is off", () => {
    const origin = new URL(DEFAULTS.t3Url).origin;
    const { onRuntimeMessage, calls } = makeSidePanelHarness({ mode: "native" });

    onRuntimeMessage(
      { type: "CONTENT_INJECT_STATUS", ok: true, reason: "manual" },
      { id: EXT_ID, url: `${origin}/chat/1`, origin, tab: { id: 3, url: `${origin}/chat/1` } },
    );

    assert.deepEqual(calls.toasts, []);
  });
});

// ---------------------------------------------------------------------------
// I4 - background sender validation regression coverage
// ---------------------------------------------------------------------------

describe("I4 background privileged extension-page sender gate", () => {
  const load = (settings = {}) =>
    loadFunctions(BACKGROUND, ["extensionOrigin", "isTrustedExtensionPage"], {
      chrome: makeOptionsChrome(),
      SELF_EXT_PREFIX: EXT_PREFIX,
      settings: { ...DEFAULTS, ...settings },
    });

  it("accepts an extension page of this extension", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(
      isTrustedExtensionPage({
        id: EXT_ID,
        url: `${EXT_PREFIX}options.html`,
        origin: `moz-extension://${EXT_ID}`,
      }),
      true,
    );
  });

  it("accepts an extension page sender without an explicit origin", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, url: `${EXT_PREFIX}sidepanel.html` }), true);
  });

  it("rejects a foreign extension id", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(
      isTrustedExtensionPage({
        id: "someotherextensionidhere",
        url: `moz-extension://2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e/options.html`,
      }),
      false,
    );
  });

  it("rejects content-script and web-page senders", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(
      isTrustedExtensionPage({
        id: EXT_ID,
        url: "https://evil.example/",
        origin: "https://evil.example",
        tab: { id: 3, url: "https://evil.example/" },
      }),
      false,
    );
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, tab: { id: 3 } }), false);
  });

  it("rejects senders with a missing or malformed url", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(isTrustedExtensionPage(undefined), false);
    assert.equal(isTrustedExtensionPage(null), false);
    assert.equal(isTrustedExtensionPage({ id: EXT_ID }), false);
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, url: 42 }), false);
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, url: "not a url" }), false);
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, url: `${EXT_PREFIX}x`, origin: "https://evil.example" }), false);
  });
});

describe("I4 background embed-content sender gate", () => {
  const load = (settings = { mode: "embed", t3Url: T3_ORIGIN }) =>
    loadFunctions(BACKGROUND, ["configuredT3Origin", "isTrustedEmbedContentSender"], {
      chrome: makeOptionsChrome(),
      SELF_EXT_PREFIX: EXT_PREFIX,
      settings: { ...DEFAULTS, ...settings },
      DEFAULTS,
    });

  it("accepts the exact configured T3 origin", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: `${T3_ORIGIN}/chat/1`, origin: T3_ORIGIN, tab: { id: 3 } }),
      true,
    );
  });

  it("rejects a wrong extension id", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(
      isTrustedEmbedContentSender({ id: "someotherextensionidhere", url: `${T3_ORIGIN}/`, origin: T3_ORIGIN }),
      false,
    );
  });

  it("rejects a subdomain spoof of the configured origin", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: "http://t3.127.0.0.1:3773.evil.example/", origin: "http://t3.127.0.0.1:3773.evil.example" }),
      false,
    );
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: "http://127.0.0.1:3773.evil.example/", origin: "http://127.0.0.1:3773.evil.example" }),
      false,
    );
  });

  it("rejects a port mismatch", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: "http://127.0.0.1:4999/", origin: "http://127.0.0.1:4999" }),
      false,
    );
  });

  it("rejects an origin-less sender whose url is a different origin", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(isTrustedEmbedContentSender({ id: EXT_ID, url: "https://evil.example/x" }), false);
    assert.equal(isTrustedEmbedContentSender({ id: EXT_ID }), false);
  });

  it("rejects every embed sender while embed mode is off", () => {
    const { isTrustedEmbedContentSender } = load({ mode: "native", t3Url: T3_ORIGIN });
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: `${T3_ORIGIN}/`, origin: T3_ORIGIN, tab: { id: 3 } }),
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// L3 - a denied host permission aborts the save
// ---------------------------------------------------------------------------

function makeOptionsUi(overrides = {}) {
  const ui = {
    status: makeStatusEl(),
    keysStatus: makeStatusEl(),
    bridgeUrl: { value: "http://127.0.0.1:4773", focus() {} },
    t3Url: { value: "http://127.0.0.1:3773" },
    ollamaUrl: { value: "http://127.0.0.1:11434" },
    llamaCppUrl: { value: "http://127.0.0.1:8080" },
    opencodeServeUrl: { value: "http://127.0.0.1:4747" },
    openaiBaseUrl: { value: "https://api.example.test/v1" },
    openaiKey: { value: "sk-live-123" },
    anthropicKey: { value: "" },
    geminiKey: { value: "" },
    bridgeToken: { value: "" },
    tagTemplate: { value: DEFAULTS.tagTemplate },
    ollamaNumCtx: { value: "4096" },
    autoSync: { checked: true },
    allowRemoteEmbedCookies: { checked: false },
    includePageContext: { checked: true },
    persistChatHistory: { checked: true },
    conciseMode: { checked: false },
  };
  return Object.assign(ui, overrides);
}

describe("L3 options save aborts when the host permission is denied", () => {
  function loadSave(options) {
    const { chrome, ui } = options;
    const syncWrites = [];
    const localWrites = [];
    chrome.storage.sync.set = async (patch) => {
      syncWrites.push(patch);
    };
    chrome.storage.local.set = async (patch) => {
      localWrites.push(patch);
    };
    const functions = loadFunctions(
      OPTIONS,
      ["ensureSecretsStorageAccess", "writeSecretsLocal", "ensureOriginPermissions", "onSave"],
      {
        chrome,
        ui,
        toHostPermissionPattern,
        isLoopbackUrl,
        settings: { ...DEFAULTS },
        savedBridgeUrl: "http://127.0.0.1:4773",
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
    return { ...functions, syncWrites, localWrites };
  }

  it("leaves stored settings untouched and explains why", async () => {
    const ui = makeOptionsUi();
    ui.bridgeToken.value = "nope-should-not-be-saved";
    const { onSave, syncWrites, localWrites } = loadSave({
      chrome: makeOptionsChrome({
        permissions: {
          contains: async () => false,
          request: async () => false,
        },
      }),
      ui,
    });

    await onSave({ preventDefault() {} });

    assert.equal(syncWrites.length, 0, "settings must not be saved");
    assert.equal(localWrites.length, 0, "the bridge token must not be saved");
    assert.equal(ui.status.kind, "error");
    assert.match(ui.status.textContent, /permission/i);
    assert.match(ui.status.textContent, /not saved/i);
    assert.match(ui.status.textContent, /http:\/\/127\.0\.0\.1\/\*/);
    assert.match(ui.status.textContent, /Grant local bridge access/);
  });

  it("saves normally when every endpoint is granted", async () => {
    const ui = makeOptionsUi();
    ui.bridgeToken.value = "bridge-token-abc";
    const { onSave, syncWrites, localWrites } = loadSave({
      chrome: makeOptionsChrome(),
      ui,
    });

    await onSave({ preventDefault() {} });

    assert.equal(syncWrites.length, 1);
    assert.equal(localWrites.length, 1);
    assert.equal(localWrites[0][BRIDGE_TOKEN_KEY], "bridge-token-abc");
  });

  it("aborts the API-key save when its base URL permission is denied", async () => {
    const keysStatus = makeStatusEl();
    const ui = makeOptionsUi({ keysStatus });
    const localWrites = [];
    const chrome = makeOptionsChrome({ local: makeStorageStub().area });
    chrome.storage.local.set = async (patch) => {
      localWrites.push(patch);
    };

    const { onSaveApiKeys } = loadFunctions(OPTIONS, ["ensureSecretsStorageAccess", "writeSecretsLocal", "onSaveApiKeys"], {
      chrome,
      ui,
      ensureOriginPermission: async () => false,
      settings: { ...DEFAULTS },
      savedOpenAiBaseUrl: "",
      apiKeys: {},
      confirmOriginChange: () => true,
      normalizeT3Url,
      isPlaintextRemoteUrl,
      sameOrigin,
      hydrateForm: () => {},
      scanAndAutoConfigure: async () => {},
      setStatus: (el, message, kind = "success") => {
        el.textContent = message;
        el.kind = kind;
      },
      DEFAULTS,
      API_KEYS_KEY,
    });

    await onSaveApiKeys();

    assert.equal(localWrites.length, 0);
    assert.equal(keysStatus.kind, "error");
    assert.match(keysStatus.textContent, /permission/i);
  });

  it("saves the API keys when the base URL permission is granted", async () => {
    const keysStatus = makeStatusEl();
    const ui = makeOptionsUi({ keysStatus });
    const localWrites = [];
    const chrome = makeOptionsChrome({ local: makeStorageStub().area });
    chrome.storage.local.set = async (patch) => {
      localWrites.push(patch);
    };

    const { onSaveApiKeys } = loadFunctions(OPTIONS, ["ensureSecretsStorageAccess", "writeSecretsLocal", "onSaveApiKeys"], {
      chrome,
      ui,
      ensureOriginPermission: async () => true,
      settings: { ...DEFAULTS },
      savedOpenAiBaseUrl: "",
      apiKeys: {},
      confirmOriginChange: () => true,
      normalizeT3Url,
      isPlaintextRemoteUrl,
      sameOrigin,
      hydrateForm: () => {},
      scanAndAutoConfigure: async () => {},
      setStatus: (el, message, kind = "success") => {
        el.textContent = message;
        el.kind = kind;
      },
      DEFAULTS,
      API_KEYS_KEY,
    });

    await onSaveApiKeys();

    assert.equal(localWrites.length, 1);
    assert.equal(localWrites[0][API_KEYS_KEY]["openai-api"], "sk-live-123");
  });
});

describe("L3 ensureOriginPermission reports denial instead of throwing", () => {
  const load = (permissions) =>
    loadFunctions(OPTIONS, ["ensureOriginPermission"], {
      chrome: makeOptionsChrome({ permissions }),
      toHostPermissionPattern,
    });

  it("returns true when the permission is already granted", async () => {
    const { ensureOriginPermission } = load({
      contains: async () => true,
      request: async () => {
        throw new Error("must not be called");
      },
    });
    assert.equal(await ensureOriginPermission("https://api.example.test/v1"), true);
  });

  it("returns false when the user denies the request", async () => {
    const { ensureOriginPermission } = load({
      contains: async () => false,
      request: async () => false,
    });
    assert.equal(await ensureOriginPermission("https://api.example.test/v1"), false);
  });

  it("returns false when the request throws", async () => {
    const { ensureOriginPermission } = load({
      contains: async () => false,
      request: async () => {
        throw new Error("User gesture required.");
      },
    });
    assert.equal(await ensureOriginPermission("https://api.example.test/v1"), false);
  });

  it("returns false for a non-http endpoint", async () => {
    const { ensureOriginPermission } = load({ contains: async () => true, request: async () => true });
    assert.equal(await ensureOriginPermission("moz-extension://abc/x"), false);
  });

  it("asks Firefox with a port-less match pattern for host:port endpoints", async () => {
    const checked = [];
    const requested = [];
    const { ensureOriginPermission } = load({
      contains: async (opts) => {
        checked.push(opts);
        return false;
      },
      request: async (opts) => {
        requested.push(opts);
        return true;
      },
    });
    assert.equal(await ensureOriginPermission("http://127.0.0.1:4774/v1"), true);
    assert.deepEqual(checked, [{ origins: ["http://127.0.0.1/*"] }]);
    assert.deepEqual(requested, [{ origins: ["http://127.0.0.1/*"] }]);
  });
});

// ---------------------------------------------------------------------------
// Bridge-call correctness and strict Firefox-only runtime source
// ---------------------------------------------------------------------------

describe("bridge-call correctness and Firefox-only source", () => {
  it("options and sidepanel fetchBridgeJson forward method/headers/body and force ok:false on error bodies (C2/S3)", async () => {
    for (const [label, source] of [
      ["options", OPTIONS],
      ["sidepanel", SIDEPANEL],
    ]) {
      const fetchCalls = [];
      const { fetchBridgeJson } = loadFunctions(source, ["fetchBridgeJson"], {
        bridgeHeaders: (targetUrl, extra = {}) => ({ ...extra, Authorization: "Bearer test-token" }),
        fetch: async (url, init) => {
          fetchCalls.push({ url, init });
          return {
            status: 400,
            ok: false,
            json: async () => ({ ok: true, error: "Bad request", extra: 7 }),
          };
        },
        AbortController,
        setTimeout,
        clearTimeout,
      });
      const body = JSON.stringify({ agent: "opencode" });
      const result = await fetchBridgeJson("http://127.0.0.1:4773/api/browse/configure", 1200, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      assert.equal(fetchCalls.length, 1, label);
      assert.equal(fetchCalls[0].init.method, "POST", label);
      assert.equal(fetchCalls[0].init.body, body, label);
      assert.deepEqual(
        fetchCalls[0].init.headers,
        { "Content-Type": "application/json", Authorization: "Bearer test-token" },
        label,
      );
      assert.equal(result.ok, false, `${label}: error body cannot override ok=false`);
      assert.equal(result.httpStatus, 400, label);
      assert.equal(result.extra, 7, label);
    }
  });

  it("runtime extension source contains no Ardia or Chromium runtime branches", () => {
    for (const [label, source] of [
      ["background", BACKGROUND],
      ["sidepanel", SIDEPANEL],
      ["options", OPTIONS],
    ]) {
      assert.equal(/\bardi[a]/i.test(source), false, `${label} must not reference Ardia`);
      assert.doesNotMatch(source, /sidePanel/, `${label} must not use sidePanel`);
      assert.doesNotMatch(source, /ancestorOrigins/, `${label} must not use ancestorOrigins`);
      assert.doesNotMatch(source, /isFirefoxExtensionRuntime/, `${label} must not fork on browser runtime`);
    }
  });
});
