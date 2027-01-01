/**
 * Firefox port regression tests:
 *
 *  1. Firefox MV3 manifest structure & invariants.
 *  2. Bridge origin allowlist (moz-extension://<uuid>, chrome-extension://<id>,
 *     comma-separated BPA_ALLOWED_EXTENSION_ID, invalid origin rejection).
 *  3. storage.local.setAccessLevel behavior (Chrome fail-closed, Firefox
 *     allowed when unavailable, invoked when available).
 *  4. background.js action click -> sidebarAction.toggle(), commands ->
 *     synchronous sidebarAction.open() before any await, DNR UUID host.
 *  5. Firefox embed trust handshake without ancestorOrigins.
 *  6. discovery-helpers.mjs Firefox/BiDi/WebExtension relay parsing.
 *  7. sidepanel.js Browse prompt hint + pill states, Ardia suppressed on
 *     moz-extension:, and Firefox host_permissions grant UX.
 *
 * Usage: node --test scripts/test-firefox-port.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULTS,
  LOCAL_BRIDGE_ORIGINS,
  formatTag,
  getExtensionBridgeId,
  getExtensionHost,
  getExtensionOrigin,
  isFirefoxExtensionRuntime,
} from "../lib/config.js";
import {
  buildPromptWithProviderInstruction,
  detectInsideArdiaForPage,
  resolveEffectiveBrowserControlProvider,
  shouldIncludeOpenCodeMcpHint,
  shouldShowBrowseChip,
} from "../lib/ardia.js";
import {
  canonicalExtensionOrigin,
  isAllowedExtensionOrigin,
  parseAllowedExtensionOrigins,
} from "../bridge/origin-allowlist.mjs";
import { createFastBrowseDiscoverer } from "../bridge/discovery-helpers.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(REPO_ROOT, relativePath), "utf8");

const BACKGROUND = readSource("background.js");
const CONTENT = readSource("content.js");
const SIDEPANEL = readSource("sidepanel.js");
const OPTIONS = readSource("options.js");
const SERVER = readSource("bridge/server.mjs");

const GECKO_ID = "browse-plus-agent@meviusisback.github.io";
const UUID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const MOZ_PREFIX = `moz-extension://${UUID}/`;
const CHROME_ID = "abcdefghijklmnopabcdefghijklmnop";
const CHROME_PREFIX = `chrome-extension://${CHROME_ID}/`;
const T3_ORIGIN = "http://127.0.0.1:3773";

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

function makeEl(overrides = {}) {
  const classes = new Set();
  const attrs = new Map();
  return {
    hidden: false,
    disabled: false,
    textContent: "",
    value: "",
    dataset: {},
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        if (force === undefined ? !classes.has(name) : force) classes.add(name);
        else classes.delete(name);
      },
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Firefox MV3 manifest structure & invariants
// ---------------------------------------------------------------------------

describe("Firefox MV3 manifest structure", () => {
  const manifest = JSON.parse(readSource("manifest.json"));

  it("is a Firefox MV3 sidebar_action manifest with a gecko id", () => {
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.browser_specific_settings?.gecko?.id, GECKO_ID);
    assert.equal(manifest.browser_specific_settings?.gecko?.strict_min_version, "140.0");
    assert.deepEqual(manifest.background, { scripts: ["background.js"], type: "module" });
    assert.equal(manifest.sidebar_action?.default_panel, "sidepanel.html");
    assert.equal(manifest.sidebar_action?.default_title, "Browse Plus Agent");
    assert.deepEqual(manifest.sidebar_action?.default_icon, {
      "16": "icons/icon16.png",
      "48": "icons/icon48.png",
      "128": "icons/icon128.png",
    });
  });

  it("declares no developer-side data collection for AMO", () => {
    const gecko = manifest.browser_specific_settings?.gecko;
    assert.equal(gecko?.strict_min_version, "140.0");
    assert.deepEqual(gecko?.data_collection_permissions, { required: ["none"] });
  });

  it("has no Chromium-only fields and zero static content scripts", () => {
    assert.equal(manifest.minimum_chrome_version, undefined);
    assert.equal(manifest.side_panel, undefined);
    assert.equal(manifest.background.service_worker, undefined);
    assert.ok(!manifest.permissions.includes("sidePanel"));
    assert.equal(manifest.content_scripts, undefined);
  });

  it("keeps the required permissions, host permissions, commands and options", () => {
    assert.deepEqual(manifest.permissions, [
      "tabs",
      "activeTab",
      "storage",
      "cookies",
      "scripting",
      "alarms",
      "declarativeNetRequestWithHostAccess",
    ]);
    assert.ok(manifest.host_permissions.includes("http://127.0.0.1/*"));
    assert.ok(manifest.host_permissions.includes("http://localhost/*"));
    assert.ok(manifest.optional_host_permissions.includes("<all_urls>"));
    assert.ok(!manifest.host_permissions.includes("<all_urls>"));
    assert.ok(manifest.commands?.["capture-screenshot"]);
    assert.ok(manifest.commands?.["focus-sidebar"]);
    assert.equal(manifest.options_ui?.page, "options.html");
    assert.equal(manifest.action?.default_title, "Open Browse Plus Agent");
  });
});

// ---------------------------------------------------------------------------
// 2. Bridge origin allowlist
// ---------------------------------------------------------------------------

describe("bridge origin allowlist", () => {
  const loadServerIsAllowedOrigin = (allowedOrigins, allowAnyOrigin = false) => {
    const fnSource = extractFunction(SERVER, "isAllowedOrigin");
    return new Function(
      "isAllowedExtensionOrigin",
      "ALLOWED_EXTENSION_ORIGINS",
      "ALLOW_ANY_EXTENSION_ORIGIN",
      `"use strict";\n${fnSource}\nreturn isAllowedOrigin;`,
    )(isAllowedExtensionOrigin, allowedOrigins, allowAnyOrigin);
  };

  const INVALID_ORIGINS = [
    "https://evil.example",
    "http://127.0.0.1:4773",
    `moz-extension://${UUID}`.replace("1a2b3c4d", "zzzzzzzz"),
    "moz-extension://not-a-uuid",
    "chrome-extension://short",
    "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
    "chrome-extension://*",
    "moz-extension://*",
    "",
    null,
    undefined,
  ];

  it("rejects every extension origin when unpinned by default (default-deny)", () => {
    const isAllowedOrigin = loadServerIsAllowedOrigin(parseAllowedExtensionOrigins(""), false);
    assert.equal(isAllowedOrigin(`moz-extension://${UUID}`), false);
    assert.equal(isAllowedOrigin(`chrome-extension://${CHROME_ID}`), false);
    for (const bad of INVALID_ORIGINS) {
      assert.equal(isAllowedOrigin(bad), false, `${String(bad)} must be rejected`);
    }
  });

  it("accepts well-formed Chrome/Firefox origins only with allowAnyOrigin opt-out, rejecting invalid origins", () => {
    const isAllowedOrigin = loadServerIsAllowedOrigin(parseAllowedExtensionOrigins(""), true);
    assert.equal(isAllowedOrigin(`moz-extension://${UUID}`), true);
    assert.equal(isAllowedOrigin(`chrome-extension://${CHROME_ID}`), true);
    for (const bad of INVALID_ORIGINS) {
      assert.equal(isAllowedOrigin(bad), false, `${String(bad)} must be rejected`);
    }
    // Pinned origins still restrict even if allowAnyOrigin is set.
    const pinned = loadServerIsAllowedOrigin(parseAllowedExtensionOrigins(CHROME_ID), true);
    assert.equal(pinned(`chrome-extension://${CHROME_ID}`), true);
    assert.equal(pinned(`moz-extension://${UUID}`), false);
  });

  it("parses comma-separated BPA_ALLOWED_EXTENSION_ID entries (IDs, UUID hosts, full origins)", () => {
    const others = "ponmlkjihgfedcbaponmlkjihgfedcba";
    const otherUuid = "aaaabbbb-cccc-4ddd-8eee-ffff00001111";
    const raw = ` ${CHROME_ID}, ${UUID} , chrome-extension://${others}, moz-extension://${otherUuid}/ , junk, https://evil.example `;
    const origins = parseAllowedExtensionOrigins(raw);
    assert.deepEqual(origins, [
      `chrome-extension://${CHROME_ID}`,
      `moz-extension://${UUID}`,
      `chrome-extension://${others}`,
      `moz-extension://${otherUuid}`,
    ]);
    const isAllowedOrigin = loadServerIsAllowedOrigin(origins);
    assert.equal(isAllowedOrigin(`chrome-extension://${CHROME_ID}`), true);
    assert.equal(isAllowedOrigin(`moz-extension://${UUID}`), true);
    assert.equal(isAllowedOrigin(`moz-extension://${otherUuid.toUpperCase()}`), true);
    assert.equal(isAllowedOrigin(`chrome-extension://${others}`), true);
    assert.equal(isAllowedOrigin("chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcbz"), false);
    assert.equal(isAllowedOrigin(`moz-extension://${otherUuid.replace("aaaa", "bbbb")}`), false);
    assert.equal(isAllowedOrigin("https://evil.example"), false);
  });

  it("canonicalizes extension origins and never emits wildcards", () => {
    assert.equal(canonicalExtensionOrigin(`moz-extension://${UUID}`), `moz-extension://${UUID}`);
    assert.equal(canonicalExtensionOrigin(`MOZ-EXTENSION://${UUID.toUpperCase()}`), `moz-extension://${UUID}`);
    assert.equal(canonicalExtensionOrigin(`chrome-extension://${CHROME_ID}`), `chrome-extension://${CHROME_ID}`);
    assert.equal(canonicalExtensionOrigin(`moz-extension://${UUID}/`), null);
    assert.equal(canonicalExtensionOrigin("chrome-extension://*"), null);
  });

    it("bridge route handles moz-extension browser-context cleanly and pins origins in source", () => {
      assert.match(SERVER, /if \(\/\^moz-extension:\\\/\\\/\/i\.test\(requestOrigin\)\) \{\s*sendJson\(req, res, 200, \{ ok: true, insideArdia: false \}\);/);
      assert.match(SERVER, /parseAllowedExtensionOrigins\(ALLOWED_EXTENSION_ID\)/);
      assert.match(SERVER, /allowAnyOrigin: ALLOW_ANY_EXTENSION_ORIGIN/);
    });
});

// ---------------------------------------------------------------------------
// 3. storage.local.setAccessLevel behavior
// ---------------------------------------------------------------------------

describe("storage.local.setAccessLevel Firefox runtime gate", () => {
  function makeRuntime(prefix, id) {
    return { id, getURL: (p = "") => `${prefix}${p}` };
  }

  function makeChrome({ prefix, id, setAccessLevel, getAccessLevel }) {
    const calls = [];
    const area = { set: async () => {}, remove: async () => {} };
    if (setAccessLevel !== undefined) {
      area.setAccessLevel = async (options) => {
        calls.push(options);
        if (setAccessLevel === "throw") throw new Error("not allowed");
      };
    }
    if (getAccessLevel !== undefined) area.getAccessLevel = getAccessLevel;
    return {
      calls,
      chrome: {
        runtime: makeRuntime(prefix, id),
        storage: { local: area },
      },
    };
  }

  const loadBackgroundCheck = (chrome) =>
    loadFunctions(BACKGROUND, ["checkTrustedStorageAccess"], { chrome, isFirefoxExtensionRuntime })
      .checkTrustedStorageAccess;
  const loadOptionsCheck = (chrome) =>
    loadFunctions(OPTIONS, ["ensureSecretsStorageAccess"], { chrome, isFirefoxExtensionRuntime })
      .ensureSecretsStorageAccess;

  for (const [label, loader] of [
    ["background", loadBackgroundCheck],
    ["options", loadOptionsCheck],
  ]) {
    it(`${label}: fails closed on chrome-extension: when setAccessLevel is missing or throws`, async () => {
      const missing = makeChrome({ prefix: CHROME_PREFIX, id: CHROME_ID, setAccessLevel: undefined });
      const missingState = await loader(missing.chrome)();
      assert.equal(missingState.ok, false, "Chrome must fail closed without setAccessLevel");

      const rejects = makeChrome({ prefix: CHROME_PREFIX, id: CHROME_ID, setAccessLevel: "throw" });
      const rejectsState = await loader(rejects.chrome)();
      assert.equal(rejectsState.ok, false, "Chrome must fail closed when setAccessLevel rejects");
      assert.equal(rejects.calls.length, 1);
    });

    it(`${label}: allows secrets on moz-extension: when setAccessLevel is unavailable`, async () => {
      const firefox = makeChrome({ prefix: MOZ_PREFIX, id: GECKO_ID, setAccessLevel: undefined });
      const state = await loader(firefox.chrome)();
      assert.equal(state.ok, true, state.error);
    });

    it(`${label}: invokes setAccessLevel and verifies it whenever available (Chrome and Firefox)`, async () => {
      for (const runtime of [
        { prefix: MOZ_PREFIX, id: GECKO_ID },
        { prefix: CHROME_PREFIX, id: CHROME_ID },
      ]) {
        const stub = makeChrome({
          ...runtime,
          setAccessLevel: true,
          getAccessLevel: async () => "TRUSTED_CONTEXTS",
        });
        const state = await loader(stub.chrome)();
        assert.equal(state.ok, true, state.error);
        assert.equal(stub.calls.length, 1);
        assert.deepEqual(stub.calls[0], { accessLevel: "TRUSTED_CONTEXTS" });
      }

      const wrongLevel = makeChrome({
        prefix: MOZ_PREFIX,
        id: GECKO_ID,
        setAccessLevel: true,
        getAccessLevel: async () => "TRUSTED_AND_UNTRUSTED_CONTEXTS",
      });
      const state = await loader(wrongLevel.chrome)();
      assert.equal(state.ok, false, "a silent access-level downgrade must fail closed");
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Sidebar open/toggle, command gesture ordering, DNR UUID host
// ---------------------------------------------------------------------------

describe("background.js Firefox sidebar and DNR wiring", () => {
  it("action.onClicked toggles browser.sidebarAction synchronously", () => {
    const calls = [];
    const previous = globalThis.browser;
    globalThis.browser = { sidebarAction: { toggle: () => calls.push("toggle") } };
    try {
      const { handleActionClicked } = loadFunctions(BACKGROUND, ["handleActionClicked"], {});
      handleActionClicked();
      assert.deepEqual(calls, ["toggle"]);
      assert.match(BACKGROUND, /chrome\.action\?\.onClicked\?\.addListener\(handleActionClicked\)/);
    } finally {
      if (previous === undefined) delete globalThis.browser;
      else globalThis.browser = previous;
    }
  });

  it("commands call browser.sidebarAction.open() synchronously before any await", () => {
    const events = [];
    const previous = globalThis.browser;
    globalThis.browser = {
      sidebarAction: {
        open: () => {
          events.push("sidebarAction.open");
          return Promise.resolve();
        },
      },
    };
    try {
      const chrome = {
        sidePanel: { open: () => events.push("sidePanel.open") },
        storage: { session: { set: async () => {} } },
        runtime: { sendMessage: async () => {} },
      };
      const { handleCommand } = loadFunctions(BACKGROUND, ["openSidebarFromUserGesture", "handleCommand"], {
        chrome,
        captureTabScreenshot: () => {
          events.push("captureTabScreenshot");
          return Promise.resolve();
        },
        console: { warn() {} },
      });
      const commandSource = extractFunction(BACKGROUND, "handleCommand")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      assert.doesNotMatch(commandSource, /\bawait\b/, "command handler must stay synchronous");

      handleCommand("focus-sidebar", { windowId: 7 });
      assert.equal(events[0], "sidebarAction.open", "sidebarAction.open must run first");
      assert.ok(!events.includes("sidePanel.open"), "Chromium fallback must not run when sidebarAction exists");

      events.length = 0;
      handleCommand("capture-screenshot", { windowId: 7, id: 3 });
      assert.equal(events[0], "sidebarAction.open", "screenshot command opens sidebar synchronously first");
      assert.ok(events.includes("captureTabScreenshot"));
    } finally {
      if (previous === undefined) delete globalThis.browser;
      else globalThis.browser = previous;
    }
  });

  it("falls back to chrome.sidePanel.open when browser.sidebarAction is absent", () => {
    const previous = globalThis.browser;
    delete globalThis.browser;
    try {
      const calls = [];
      const chrome = { sidePanel: { open: (options) => calls.push(options) } };
      const { openSidebarFromUserGesture } = loadFunctions(
        BACKGROUND,
        ["openSidebarFromUserGesture"],
        { chrome },
      );
      openSidebarFromUserGesture({ windowId: 11 });
      assert.deepEqual(calls, [{ windowId: 11 }]);
    } finally {
      if (previous !== undefined) globalThis.browser = previous;
    }
  });

  it("DNR initiatorDomains uses the UUID host from runtime.getURL(''), not gecko.id", async () => {
    const sessionCalls = [];
    const dynamicCalls = [];
    const dnr = {
      updateDynamicRules: async (options) => dynamicCalls.push(options),
      updateSessionRules: async (options) => sessionCalls.push(options),
    };
    const { syncEmbedDnrRules } = loadFunctions(BACKGROUND, ["syncEmbedDnrRules"], {
      chrome: {
        declarativeNetRequest: dnr,
        runtime: { id: GECKO_ID, getURL: (p = "") => `${MOZ_PREFIX}${p}` },
      },
      settings: { mode: "embed", t3Url: T3_ORIGIN },
      DEFAULTS: { t3Url: "http://127.0.0.1:3773" },
      EMBED_DNR_RULE_ID: 1001,
      getExtensionHost,
      console: { warn() {} },
    });

    await syncEmbedDnrRules();
    assert.equal(sessionCalls.length, 1);
    const rule = sessionCalls[0].addRules[0];
    assert.deepEqual(rule.condition.initiatorDomains, [UUID]);
    assert.notEqual(rule.condition.initiatorDomains[0], GECKO_ID);
    assert.equal(rule.condition.urlFilter, `|${T3_ORIGIN}/`);
    assert.deepEqual(rule.condition.resourceTypes, ["sub_frame"]);

    assert.equal(isFirefoxExtensionRuntime({ getURL: () => MOZ_PREFIX }), true);
    assert.equal(getExtensionHost({ getURL: () => MOZ_PREFIX }), UUID);
    assert.equal(getExtensionOrigin({ getURL: () => MOZ_PREFIX }), `moz-extension://${UUID}`);
    assert.equal(getExtensionBridgeId({ id: GECKO_ID, getURL: () => MOZ_PREFIX }), UUID);
    assert.equal(getExtensionBridgeId({ id: CHROME_ID, getURL: () => CHROME_PREFIX }), CHROME_ID);
    assert.equal(getExtensionOrigin({ runtime: null }), "");
  });
});

// ---------------------------------------------------------------------------
// 5. Firefox embed trust handshake without ancestorOrigins
// ---------------------------------------------------------------------------

describe("Firefox embed trust handshake", () => {
  it("background accepts only sidebar iframe senders (frameId > 0, no sender.tab) and rejects webpage/top-frame", () => {
    const chrome = {
      runtime: { id: GECKO_ID, getURL: (p = "") => `${MOZ_PREFIX}${p}` },
    };
    const settings = { mode: "embed", t3Url: T3_ORIGIN };
    const { isTrustedFirefoxEmbedPortSender } = loadFunctions(
      BACKGROUND,
      ["configuredT3Origin", "isTrustedEmbedContentSender", "isTrustedFirefoxEmbedPortSender"],
      { chrome, settings, DEFAULTS },
    );
    const sidebarSender = {
      id: GECKO_ID,
      frameId: 1,
      url: `${T3_ORIGIN}/chat/1`,
      origin: T3_ORIGIN,
    };
    assert.equal(isTrustedFirefoxEmbedPortSender(sidebarSender), true);
    assert.equal(isTrustedFirefoxEmbedPortSender({ ...sidebarSender, frameId: 0 }), false, "top frame rejected");
    assert.equal(
      isTrustedFirefoxEmbedPortSender({ ...sidebarSender, tab: { id: 3, url: "https://example.com/" } }),
      false,
      "webpage tab iframe sender.tab rejected",
    );
    assert.equal(isTrustedFirefoxEmbedPortSender({ ...sidebarSender, id: "other@ext" }), false);
    assert.equal(
      isTrustedFirefoxEmbedPortSender({ ...sidebarSender, origin: "https://evil.example", url: "https://evil.example/" }),
      false,
    );
  });

  it("background port handler sends EMBED_TRUST_OK only to the trusted sidebar iframe", () => {
    const chrome = {
      runtime: { id: GECKO_ID, getURL: (p = "") => `${MOZ_PREFIX}${p}` },
    };
    const settings = { mode: "embed", t3Url: T3_ORIGIN };
    const embedContentPorts = new Set();
    const { handleEmbedContentConnect } = loadFunctions(
      BACKGROUND,
      ["configuredT3Origin", "isTrustedEmbedContentSender", "isTrustedFirefoxEmbedPortSender", "handleEmbedContentConnect"],
      { chrome, settings, DEFAULTS, embedContentPorts, isFirefoxExtensionRuntime },
    );
    const makePort = (sender) => {
      const messages = [];
      let disconnected = false;
      let disconnectListener = null;
      return {
        sender,
        messages,
        postMessage: (message) => messages.push(message),
        disconnect: () => {
          disconnected = true;
        },
        onDisconnect: {
          addListener: (fn) => {
            disconnectListener = fn;
          },
        },
        get disconnected() {
          return disconnected;
        },
        onDisconnectFire: () => disconnectListener?.(),
      };
    };

    const sidebarPort = makePort({ id: GECKO_ID, frameId: 1, url: `${T3_ORIGIN}/`, origin: T3_ORIGIN });
    assert.equal(handleEmbedContentConnect(sidebarPort), true);
    assert.deepEqual(sidebarPort.messages, [{ type: "EMBED_TRUST_OK" }]);
    assert.equal(embedContentPorts.has(sidebarPort), true);
    sidebarPort.onDisconnectFire();
    assert.equal(embedContentPorts.has(sidebarPort), false);

    const tabPort = makePort({
      id: GECKO_ID,
      frameId: 1,
      url: `${T3_ORIGIN}/`,
      origin: T3_ORIGIN,
      tab: { id: 9 },
    });
    assert.equal(handleEmbedContentConnect(tabPort), false);
    assert.equal(tabPort.disconnected, true);
    assert.deepEqual(tabPort.messages, []);

    const topFramePort = makePort({ id: GECKO_ID, frameId: 0, url: `${T3_ORIGIN}/`, origin: T3_ORIGIN });
    assert.equal(handleEmbedContentConnect(topFramePort), false);
    assert.equal(topFramePort.disconnected, true);
  });

  it("content.js gates trust on frame shape when ancestorOrigins is unavailable", () => {
    const load = ({
      self,
      top,
      parent,
      ancestorOrigins,
      origin = T3_ORIGIN,
      extPrefix = MOZ_PREFIX,
    }) =>
      loadFunctions(CONTENT, ["embedOriginMatches", "isFirefoxEmbedPath", "isTrustedSidePanelEmbed"], {
        DEFAULTS,
        window: {
          self,
          top,
          parent,
          location: { origin, ancestorOrigins },
        },
        chrome: { runtime: { getURL: () => extPrefix } },
      });

    const topWin = {};
    const child = {};
    // Firefox sidebar iframe: direct child, no ancestorOrigins.
    const firefoxFrame = load({ self: child, top: topWin, parent: topWin, ancestorOrigins: undefined });
    assert.equal(firefoxFrame.isFirefoxEmbedPath(), true);
    assert.equal(firefoxFrame.isTrustedSidePanelEmbed(T3_ORIGIN), true);
    assert.equal(firefoxFrame.isTrustedSidePanelEmbed("http://127.0.0.1:9999"), false);

    // Top frame and nested frames are rejected.
    const topFrame = load({ self: topWin, top: topWin, parent: topWin, ancestorOrigins: undefined });
    assert.equal(topFrame.isTrustedSidePanelEmbed(T3_ORIGIN), false);
    const nested = load({ self: child, top: topWin, parent: {}, ancestorOrigins: undefined });
    assert.equal(nested.isTrustedSidePanelEmbed(T3_ORIGIN), false);

    // Chromium ancestorOrigins check still applies when present.
    const chromeFrame = load({
      self: child,
      top: topWin,
      parent: topWin,
      ancestorOrigins: [CHROME_PREFIX.replace(/\/$/, "")],
      extPrefix: CHROME_PREFIX,
    });
    assert.equal(chromeFrame.isFirefoxEmbedPath(), false);
    assert.equal(chromeFrame.isTrustedSidePanelEmbed(T3_ORIGIN), true);
    const badChrome = load({
      self: child,
      top: topWin,
      parent: topWin,
      ancestorOrigins: ["chrome-extension://someotherid"],
      extPrefix: CHROME_PREFIX,
    });
    assert.equal(badChrome.isTrustedSidePanelEmbed(T3_ORIGIN), false);

    // content.js waits for EMBED_TRUST_OK before activating injection.
    assert.match(CONTENT, /message\?\.type === "EMBED_TRUST_OK"/);
    assert.match(CONTENT, /async function init\(\)[\s\S]*?awaitEmbedTrust\(\)/);
    assert.match(BACKGROUND, /port\.postMessage\(\{ type: "EMBED_TRUST_OK" \}\)/);
  });
});

// ---------------------------------------------------------------------------
// 6. discovery-helpers Firefox/BiDi/WebExtension parsing
// ---------------------------------------------------------------------------

describe("discovery-helpers Firefox bridge parsing", () => {
  const makeDiscoverer = (browsers, extra = {}) =>
    createFastBrowseDiscoverer({
      probeHttp: async () => ({
        reachable: true,
        status: 200,
        text: JSON.stringify({
          connected: true,
          extension: { connected: true },
          browsers,
          tabs: [],
          ...extra,
        }),
      }),
      findBinary: () => null,
      execAsync: async () => ({ ok: false, stdout: "", stderr: "" }),
    });

  it("Chrome-only relay reports firefoxConnected false", async () => {
    const discoverer = makeDiscoverer([
      {
        id: "chrome-omarchy",
        name: "Chrome",
        driver: "chrome",
        protocol: "cdp",
        transport: "websocket",
        connected: true,
        default: true,
        preferred: true,
        version: "130.0",
        tabs: 3,
      },
    ]);
    const payload = await discoverer.discover();
    assert.equal(payload.extensionConnected, true);
    assert.equal(payload.firefoxConnected, false);
    assert.equal(payload.firefoxBrowser, null);
    assert.equal(payload.firefoxTransport, null);
    assert.equal(payload.browsers[0].name, "Chrome");
  });

  it("Firefox WebDriver BiDi relay reports firefoxConnected true and transport bidi", async () => {
    const discoverer = makeDiscoverer([
      { id: "chrome", name: "Chrome", driver: "chrome", protocol: "cdp", connected: true },
      {
        id: "firefox-bidi",
        name: "Firefox",
        driver: "firefox",
        protocol: "bidi",
        transport: "websocket",
        connected: true,
        preferred: true,
        version: "128.0",
        tabs: 2,
      },
    ]);
    const payload = await discoverer.discover();
    assert.equal(payload.firefoxConnected, true);
    assert.equal(payload.firefoxTransport, "bidi");
    assert.equal(payload.firefoxBrowser?.id, "firefox-bidi");
    assert.equal(payload.firefoxBrowser?.tabs, 2);
  });

  it("Firefox WebExtension add-on relay reports firefoxConnected true and transport webext", async () => {
    const discoverer = makeDiscoverer([
      {
        id: "firefox-webext",
        name: "Firefox (Zen)",
        driver: "webext",
        protocol: "webext",
        transport: "webext",
        connected: true,
        default: true,
      },
    ]);
    const payload = await discoverer.discover();
    assert.equal(payload.firefoxConnected, true);
    assert.equal(payload.firefoxTransport, "webext");
    assert.equal(payload.firefoxBrowser?.id, "firefox-webext");
  });

  it("disconnected Firefox entries do not count as connected", async () => {
    const discoverer = makeDiscoverer([
      { id: "firefox", name: "Firefox", driver: "firefox", protocol: "bidi", connected: false },
    ]);
    const payload = await discoverer.discover();
    assert.equal(payload.firefoxConnected, false);
    assert.equal(payload.firefoxBrowser, null);
    assert.equal(payload.firefoxTransport, null);
  });
});

// ---------------------------------------------------------------------------
// 7. sidepanel Firefox Browse pill, prompt hint, Ardia suppression, grant UX
// ---------------------------------------------------------------------------

describe("sidepanel.js Firefox awareness", () => {
  function renderPill(browseStatus, statePatch = {}, runtimePrefix = MOZ_PREFIX) {
    const ui = { browsePill: makeEl({ hidden: true }) };
    const state = {
      settings: { browserControlProvider: "auto" },
      insideArdia: false,
      ardiaStatus: null,
      bridgeOnline: true,
      activeTab: { url: "https://docs.example.test/a", title: "Docs", tabId: 1 },
      discoveredAgents: [{ id: "opencode", name: "OpenCode", browseSupport: "mcp", browseConfigured: true }],
      browseStatus,
      ...statePatch,
    };
    const chrome = {
      runtime: {
        id: runtimePrefix === MOZ_PREFIX ? GECKO_ID : CHROME_ID,
        getURL: () => runtimePrefix,
        sendMessage: async () => ({ ok: true }),
      },
    };
    const { renderBrowsePill } = loadFunctions(
      SIDEPANEL,
      ["getCurrentEffectiveBrowserProvider", "renderBrowsePill"],
      {
        ui,
        state,
        chrome,
        isFirefoxExtensionRuntime,
        resolveEffectiveBrowserControlProvider,
        shouldShowBrowseChip,
        getEffectiveActiveAgentId: () => "opencode",
      },
    );
    renderBrowsePill();
    return ui.browsePill;
  }

  it("BiDi connected pill is active and never asks to click an icon on the page", () => {
    const pill = renderPill({
      installed: true,
      extensionConnected: false,
      firefoxConnected: true,
      firefoxTransport: "bidi",
      firefoxBrowser: { id: "firefox-1", name: "Firefox", connected: true },
      tabs: [],
    });
    assert.equal(pill.textContent, "Browse");
    assert.equal(pill.classList.contains("is-ok"), true);
    assert.equal(pill.classList.contains("is-err"), false);
    assert.match(pill.dataset.tooltip, /BiDi/);
    assert.doesNotMatch(pill.dataset.tooltip, /Click the Opencode Browse icon on the page/);
  });

  it("WebExtension connected pill tracks tab lending and references the Firefox add-on popup", () => {
    const on = renderPill({
      installed: true,
      extensionConnected: true,
      firefoxConnected: true,
      firefoxTransport: "webext",
      firefoxBrowser: { id: "firefox-webext", name: "Firefox", connected: true },
      tabs: [{ id: 1, url: "https://docs.example.test/a", lent: true }],
    });
    assert.equal(on.classList.contains("is-ok"), true);
    assert.match(on.dataset.tooltip, /add-on/i);

    const off = renderPill({
      installed: true,
      extensionConnected: true,
      firefoxConnected: true,
      firefoxTransport: "webext",
      firefoxBrowser: { id: "firefox-webext", name: "Firefox", connected: true },
      tabs: [],
    });
    assert.equal(off.classList.contains("is-err"), true);
    assert.match(off.dataset.tooltip, /add-on popup/i);
    assert.match(off.dataset.tooltip, /browse@anoma\.ly/);
  });

  it("Chrome-only relay never shows green for Firefox; points to browse firefox --webext / browse firefox", () => {
    for (const firefoxBrowser of [null, { id: "firefox", name: "Firefox", connected: false }]) {
      const pill = renderPill({
        installed: true,
        extensionConnected: true,
        firefoxConnected: false,
        firefoxTransport: null,
        firefoxBrowser,
        browsers: [{ id: "chrome", name: "Chrome", connected: true }],
        tabs: [{ id: 1, url: "https://docs.example.test/a", lent: true }],
      });
      assert.equal(pill.classList.contains("is-ok"), false, "must not show green for Chrome-only relay");
      assert.equal(pill.classList.contains("is-warn"), true);
      assert.match(pill.dataset.tooltip, /Firefox is not connected/i);
      assert.match(pill.dataset.tooltip, /browse firefox --webext/);
      assert.match(pill.dataset.tooltip, /browse firefox/);
    }
  });

  async function buildPromptForRuntime(runtimePrefix) {
    const state = {
      settings: { ...DEFAULTS, conciseMode: false },
      insideArdia: false,
      ardiaStatus: null,
      attachTab: false,
      activeTab: null,
      messages: [],
      userProfile: {},
      browseStatus: { firefoxBrowser: { id: "firefox-1", name: "Firefox", connected: true } },
      sessionId: "",
      sessionAgentId: "",
      sessionProfile: "",
    };
    const scope = {
      state,
      getAvailableChatAgents: () => [
        { id: "opencode", name: "OpenCode", browseSupport: "mcp", browseConfigured: true, directApi: false },
      ],
      isQuickNavPrompt: () => false,
      formatTag,
      DEFAULTS,
      wrapUntrustedPageSnapshot: (text) => String(text),
      getBoundSessionId: () => "",
      getAgentProfile: () => "",
      isFirefoxExtensionRuntime,
      resolveEffectiveBrowserControlProvider,
      shouldIncludeOpenCodeMcpHint,
      buildPromptWithProviderInstruction,
      chrome: {
        runtime: {
          id: runtimePrefix === MOZ_PREFIX ? GECKO_ID : CHROME_ID,
          getURL: () => runtimePrefix,
          sendMessage: async () => ({ ok: true }),
        },
      },
    };
    const { buildOptimizedPrompt } = loadFunctions(
      SIDEPANEL,
      ["getCurrentEffectiveBrowserProvider", "buildOptimizedPrompt"],
      scope,
    );
    return buildOptimizedPrompt("Summarize this page", "opencode", {
      attachTab: false,
      includeProfile: false,
      skipPageSnapshot: true,
    });
  }

  it("MCP prompt hint targets firefoxBrowser.id on Firefox runtime only", async () => {
    const firefoxOutbound = await buildPromptForRuntime(MOZ_PREFIX);
    const firefoxHint = firefoxOutbound.split("\n").find((line) => line.startsWith("[Browser:"));
    assert.ok(firefoxHint, "browser hint must be present");
    assert.match(firefoxHint, /\[Browser: Use the "browse" MCP tools/);
    assert.ok(firefoxHint.includes('browser: "firefox-1"'), "hint must target firefoxBrowser.id");
    assert.match(firefoxHint, /Firefox/);
    assert.doesNotMatch(firefoxHint, /lent tab/, "Firefox hint must not use Chromium add-on lending wording");

    const chromeOutbound = await buildPromptForRuntime(CHROME_PREFIX);
    const chromeHint = chromeOutbound.split("\n").find((line) => line.startsWith("[Browser:"));
    assert.ok(chromeHint, "browser hint must be present");
    assert.match(chromeHint, /lent tab/);
    assert.doesNotMatch(chromeHint, /on Firefox/i, "Chromium runtime must never be told to operate Firefox");
    assert.ok(!chromeHint.includes('browser: "firefox-1"'), "Chromium runtime must not target the Firefox browser id");
  });

  it("Chromium runtime Browse pill does not use Firefox-specific messaging", () => {
    const chromeOnly = renderPill(
      {
        installed: true,
        extensionConnected: true,
        firefoxConnected: true,
        firefoxTransport: "webext",
        firefoxBrowser: { id: "firefox-webext", name: "Firefox", connected: true },
        tabs: [{ id: 1, url: "https://docs.example.test/a", lent: true }],
      },
      {},
      CHROME_PREFIX,
    );
    assert.equal(chromeOnly.classList.contains("is-ok"), true);
    assert.doesNotMatch(chromeOnly.dataset.tooltip, /Firefox|add-on/i);

    const noChromeExtension = renderPill(
      {
        installed: true,
        extensionConnected: false,
        firefoxConnected: true,
        firefoxTransport: "webext",
        firefoxBrowser: { id: "firefox-webext", name: "Firefox", connected: true },
        tabs: [],
      },
      {},
      CHROME_PREFIX,
    );
    assert.equal(noChromeExtension.classList.contains("is-err"), true);
    assert.doesNotMatch(noChromeExtension.dataset.tooltip, /Firefox|browse firefox|add-on/i);
  });

  it("options Browse Health pairs Firefox-only relays on Firefox runtime only", () => {
    function renderHealth(browse, runtimePrefix = MOZ_PREFIX) {
      const ui = {
        chkCliBadge: makeEl(),
        chkCliDetail: makeEl(),
        chkRelayBadge: makeEl(),
        chkRelayDetail: makeEl(),
        chkExtBadge: makeEl(),
        chkExtDetail: makeEl(),
        chkFirefoxBadge: makeEl(),
        chkFirefoxDetail: makeEl(),
        chkAgentsBadge: makeEl(),
        chkAgentsDetail: makeEl(),
        configureBrowseBtn: makeEl(),
        browseGuide: { open: false },
      };
      const { renderBrowseHealth } = loadFunctions(OPTIONS, ["renderBrowseHealth"], {
        ui,
        chrome: {
          runtime: {
            id: runtimePrefix === MOZ_PREFIX ? GECKO_ID : CHROME_ID,
            getURL: () => runtimePrefix,
          },
        },
        isFirefoxExtensionRuntime,
        setTile: (badgeEl, detailEl, kind, badgeText, detailText) => {
          badgeEl.className = `badge${kind ? ` badge-${kind}` : ""}`;
          badgeEl.textContent = badgeText;
          detailEl.textContent = detailText;
        },
      });
      renderBrowseHealth(browse, true);
      return ui;
    }

    const healthyFirefoxOnly = {
      installed: true,
      version: "1.2.3",
      executable: "/usr/local/bin/browse",
      relayRunning: true,
      relayEndpoint: "http://127.0.0.1:19988",
      extensionConnected: false,
      firefoxConnected: true,
      firefoxTransport: "webext",
      firefoxBrowser: { id: "firefox-webext", name: "Firefox", connected: true },
      browsers: [{ id: "firefox-webext", name: "Firefox", connected: true }],
      configuredAgents: [{ id: "opencode", name: "OpenCode" }],
    };

    const firefoxUi = renderHealth(healthyFirefoxOnly, MOZ_PREFIX);
    assert.equal(firefoxUi.chkExtBadge.className, "badge badge-ok");
    assert.equal(firefoxUi.chkExtBadge.textContent, "Connected");
    assert.equal(firefoxUi.chkFirefoxBadge.className, "badge badge-ok");
    assert.equal(firefoxUi.browseGuide.open, false, "healthy Firefox-only relay collapses the guide");

    const chromiumUi = renderHealth(healthyFirefoxOnly, CHROME_PREFIX);
    assert.equal(chromiumUi.chkExtBadge.className, "badge badge-warn");
    assert.equal(chromiumUi.chkExtBadge.textContent, "Not paired");
    assert.equal(chromiumUi.browseGuide.open, true, "Chromium must not claim Firefox pairing");
  });

  it("Ardia detection short-circuits to false on moz-extension: with zero bridge POSTs", async () => {
    const previousChrome = globalThis.chrome;
    globalThis.chrome = { runtime: { getURL: () => MOZ_PREFIX, id: GECKO_ID } };
    try {
      let fetchCalls = 0;
      const state = {};
      const inside = await detectInsideArdiaForPage({
        fetchJson: async () => {
          fetchCalls += 1;
          return { ok: true, insideArdia: true };
        },
        storageLocal: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
        bridgeUrl: DEFAULTS.bridgeUrl,
        state,
      });
      assert.equal(inside, false);
      assert.equal(fetchCalls, 0, "Firefox must never POST /api/ardia/browser-context");
      assert.equal(state.insideArdia, false);

      const pill = renderPill(
        {
          installed: true,
          extensionConnected: true,
          firefoxConnected: true,
          firefoxTransport: "webext",
          tabs: [{ id: 1, url: "https://docs.example.test/a", lent: true }],
        },
        { insideArdia: false },
      );
      assert.equal(pill.hidden, false, "Browse chip stays visible on Firefox");
    } finally {
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });

  // F6/F7 diagnostics and GET_ACTIVE_TAB trust symmetry
  it("bridge startup log distinguishes unset vs invalid BPA_ALLOWED_EXTENSION_ID entries", () => {
    const runLog = (vars) => {
      const logs = [];
      const warns = [];
      const { logExtensionOriginPolicy } = loadFunctions(SERVER, ["logExtensionOriginPolicy"], {
        ...vars,
        console: { log: (msg) => logs.push(String(msg)), warn: (msg) => warns.push(String(msg)) },
      });
      logExtensionOriginPolicy();
      return { logs, warns };
    };

    const pinned = runLog({
      ALLOWED_EXTENSION_ORIGINS: [`moz-extension://${UUID}`],
      ALLOWED_EXTENSION_ID: UUID,
      ALLOW_ANY_EXTENSION_ORIGIN: false,
    });
    assert.match(pinned.logs.join("\n"), /pinned to: moz-extension:\/\//);
    assert.equal(pinned.warns.length, 0);

    const invalidOnly = runLog({
      ALLOWED_EXTENSION_ORIGINS: [],
      ALLOWED_EXTENSION_ID: "not-valid,junk",
      ALLOW_ANY_EXTENSION_ORIGIN: false,
    });
    assert.equal(invalidOnly.logs.length, 0);
    assert.match(invalidOnly.warns.join("\n"), /no valid extension origin entries were parsed/i);
    assert.match(invalidOnly.warns.join("\n"), /every browser extension origin is rejected/i);
    assert.doesNotMatch(invalidOnly.warns.join("\n"), /BPA_ALLOWED_EXTENSION_ID is not set/i);

    const invalidWithOptOut = runLog({
      ALLOWED_EXTENSION_ORIGINS: [],
      ALLOWED_EXTENSION_ID: "junk",
      ALLOW_ANY_EXTENSION_ORIGIN: true,
    });
    assert.match(invalidWithOptOut.warns.join("\n"), /no valid extension origin entries were parsed/i);
    assert.match(invalidWithOptOut.warns.join("\n"), /pinning is disabled/i);

    const unset = runLog({
      ALLOWED_EXTENSION_ORIGINS: [],
      ALLOWED_EXTENSION_ID: "",
      ALLOW_ANY_EXTENSION_ORIGIN: false,
    });
    assert.match(unset.warns.join("\n"), /BPA_ALLOWED_EXTENSION_ID is not set/i);
    assert.match(unset.warns.join("\n"), /every browser extension origin is rejected/i);

    const optOut = runLog({
      ALLOWED_EXTENSION_ORIGINS: [],
      ALLOWED_EXTENSION_ID: "",
      ALLOW_ANY_EXTENSION_ORIGIN: true,
    });
    assert.match(optOut.warns.join("\n"), /pinning is disabled/i);
  });

  it("GET_ACTIVE_TAB embed branch enforces the Firefox sender shape on moz-extension: runtime", () => {
    assert.match(BACKGROUND, /message\?\.type === "GET_ACTIVE_TAB" && isTrustedEmbedSender\(sender\)/);
    const makeSender = (overrides = {}) => ({
      id: GECKO_ID,
      frameId: 1,
      origin: T3_ORIGIN,
      url: `${T3_ORIGIN}/chat/1`,
      ...overrides,
    });
    const loadTrust = (runtimePrefix) => {
      const chrome = {
        runtime: {
          id: runtimePrefix === MOZ_PREFIX ? GECKO_ID : CHROME_ID,
          getURL: (p = "") => `${runtimePrefix}${p}`,
        },
      };
      const { isTrustedEmbedSender } = loadFunctions(
        BACKGROUND,
        ["configuredT3Origin", "isTrustedEmbedContentSender", "isTrustedFirefoxEmbedPortSender", "isTrustedEmbedSender"],
        { chrome, settings: { mode: "embed", t3Url: T3_ORIGIN }, DEFAULTS, isFirefoxExtensionRuntime },
      );
      return isTrustedEmbedSender;
    };

    const firefoxTrusted = loadTrust(MOZ_PREFIX);
    assert.equal(firefoxTrusted(makeSender()), true, "sidebar iframe sender accepted");
    assert.equal(firefoxTrusted(makeSender({ tab: { id: 5 } })), false, "webpage tab sender rejected");
    assert.equal(firefoxTrusted(makeSender({ frameId: 0 })), false, "top frame rejected");
    assert.equal(firefoxTrusted(makeSender({ origin: "https://evil.example", url: "https://evil.example/" })), false);

    const chromeTrusted = loadTrust(CHROME_PREFIX);
    const chromeSender = {
      id: CHROME_ID,
      origin: T3_ORIGIN,
      url: `${T3_ORIGIN}/chat/1`,
      tab: { id: 5 },
      frameId: 1,
    };
    assert.equal(chromeTrusted(chromeSender), true, "Chromium origin check still accepts content script sender");
    assert.equal(chromeTrusted({ ...chromeSender, origin: "https://evil.example" }), false);
  });

  it("Firefox host_permissions grant banner requests loopback origins synchronously and re-probes", async () => {
    const sidepanelHtml = readSource("sidepanel.html");
    const optionsHtml = readSource("options.html");
    assert.ok(sidepanelHtml.includes('id="grantBridgeAccessBtn"'));
    assert.ok(optionsHtml.includes('id="grantBridgeAccessBtn"'));
    assert.match(sidepanelHtml, /Grant local bridge access/);
    assert.match(optionsHtml, /Grant local bridge access/);

    const requestCalls = [];
    let probed = 0;
    let requestSync = false;
    const chrome = {
      runtime: { id: GECKO_ID, getURL: () => MOZ_PREFIX },
      permissions: {
        contains: async () => false,
        request: (options) => {
          requestSync = true;
          requestCalls.push(options);
          return Promise.resolve(true);
        },
      },
    };
    const ui = { permissionBanner: makeEl({ hidden: false }) };
    const { hasLocalBridgePermission, handleGrantBridgeAccessClick } = loadFunctions(
      SIDEPANEL,
      ["hasLocalBridgePermission", "handleGrantBridgeAccessClick"],
      {
        chrome,
        ui,
        isFirefoxExtensionRuntime,
        LOCAL_BRIDGE_ORIGINS,
        toast: () => {},
        updateBridgePermissionBanner: async () => true,
        probeNativeBackends: async () => {
          probed += 1;
        },
      },
    );
    assert.equal(requestSync, false);
    handleGrantBridgeAccessClick();
    assert.equal(requestSync, true, "permissions.request must be called synchronously in the click handler");
    assert.deepEqual(requestCalls, [{ origins: [...LOCAL_BRIDGE_ORIGINS] }]);
    assert.deepEqual([...LOCAL_BRIDGE_ORIGINS], ["http://127.0.0.1/*", "http://localhost/*"]);
    assert.equal(await hasLocalBridgePermission(), false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(probed, 1, "grant must immediately re-probe the bridge");
  });

  it("setup copy uses the Firefox UUID host (never gecko.id) for BPA_ALLOWED_EXTENSION_ID", () => {
    assert.match(SIDEPANEL, /BPA_ALLOWED_EXTENSION_ID=\$\{getExtensionBridgeId\(chrome\.runtime\)\}/);
    assert.match(OPTIONS, /getExtensionBridgeId\(chrome\.runtime\)/);
    assert.match(OPTIONS, /getExtensionOrigin\(chrome\.runtime\)/);
    const envLineSource = OPTIONS.slice(OPTIONS.indexOf("const AGENT_SETUP_PROMPT"), OPTIONS.indexOf("const SYSTEMD_UNIT_TEMPLATE"));
    assert.ok(envLineSource.includes("BPA_ALLOWED_EXTENSION_ID=${EXTENSION_ID}"));
    assert.ok(OPTIONS.includes("getExtensionBridgeId(chrome.runtime)"));
    // gecko.id must not be used as the bridge allowlist value.
    assert.doesNotMatch(OPTIONS, /BPA_ALLOWED_EXTENSION_ID=\$\{chrome\.runtime\.id\}/);
    assert.doesNotMatch(SIDEPANEL, /BPA_ALLOWED_EXTENSION_ID=\$\{chrome\.runtime\.id\}/);
  });

  it("documentation and settings recommend the official AMO add-on primary path and BiDi fallback", () => {
    const docs = `${readSource("options.html")}\n${readSource("README.md")}\n${readSource("opencode/SKILL.md")}`;
    assert.ok(docs.includes("https://addons.mozilla.org/en-US/firefox/addon/opencode-browse/"));
    assert.ok(docs.includes("browse@anoma.ly"));
    assert.ok(docs.includes("browse firefox --webext"));
    assert.ok(docs.includes("browse firefox"));
    assert.ok(docs.includes("about:debugging"));
    assert.ok(docs.includes("about:addons"));
    assert.ok(docs.includes(".xpi"));
    assert.ok(docs.includes("moz-extension://"));
    assert.match(readSource("README.md"), /targets Firefox/i);
    assert.match(readSource("README.md"), /meviusisback\/browser-plus-agent/);
    assert.match(readSource("opencode/SKILL.md"), /required by default/i);
  });
});
