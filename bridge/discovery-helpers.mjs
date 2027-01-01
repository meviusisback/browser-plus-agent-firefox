/**
 * Discovery helpers (zero dependencies).
 *
 * Two independently useful pieces:
 *
 * - {@link createStaleWhileRevalidateCache}: a TTL cache that serves stale data
 *   immediately while refreshing once in the background, with a throttle for
 *   explicit `force` refreshes.
 * - {@link createFastBrowseDiscoverer}: the `/api/browse/status` fast path. The
 *   side panel polls status every 1-4s, so it must never spawn
 *   `browse status --json` on a poll: the relay is probed over HTTP and the
 *   expensive CLI setup metadata is cached for `setupTtlMs`.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_RELAY_URL = "http://127.0.0.1:19988/extension/status";
export const DEFAULT_SETUP_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MIN_FORCE_INTERVAL_MS = 2000;

const BROWSE_BINARIES = ["browse", "opencode-browse"];
const NOT_INSTALLED_NEXT_STEP = "Install browse CLI and pair the browser extension.";

// ---------------------------------------------------------------------------
// Default (dependency-free) adapters
// ---------------------------------------------------------------------------

/**
 * PATH scan, mirroring `bridge/server.mjs`'s `findBinary()`.
 *
 * @param {string[]} names
 * @returns {string | null}
 */
function defaultFindBinary(names) {
  const dirs = String(process.env.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export const DEFAULT_EXEC_GRACE_MS = 300;

/** Process-group registry for in-flight boundedExecAsync children. */
const activeBoundedChildren = new Map();

function registerBoundedChild(child) {
  if (child && child.pid) activeBoundedChildren.set(child, { pid: child.pid });
}

function unregisterBoundedChild(child) {
  if (child) activeBoundedChildren.delete(child);
}

/**
 * Synchronously kill every tracked boundedExecAsync child process group.
 * Safe to call repeatedly; intended for bridge SIGINT/SIGTERM/exit cleanup.
 */
export function terminateBoundedExecChildren(signal = "SIGKILL", killImpl = process.kill) {
  const sig = typeof signal === "string" && signal ? signal : "SIGKILL";
  const killer = typeof killImpl === "function" ? killImpl : process.kill;
  const children = Array.from(activeBoundedChildren.keys());
  let killed = 0;
  for (const child of children) {
    let delivered = false;
    try {
      delivered = killExecTree(child, sig, killer);
    } catch {
      delivered = false;
    }
    if (delivered) {
      activeBoundedChildren.delete(child);
      killed += 1;
    }
  }
  return killed;
}

/** Number of tracked in-flight bounded children (test/diagnostic helper). */
export function getTrackedBoundedChildCount() {
  return activeBoundedChildren.size;
}

function boundedErrorMessage(error) {
  const raw = String(
    typeof error === "object" && error !== null ? error.message || error.code || "" : error ?? "",
  )
    .replace(/\s+/g, " ")
    .trim();
  return raw.slice(0, 200);
}

function killExecTree(child, signal, killImpl = process.kill) {
  if (!child || !child.pid) return false;
  if (process.platform !== "win32") {
    try {
      // Negative pid targets the detached process group so grandchildren cannot
      // keep stdio open and survive after the direct child is killed.
      if (killImpl(-child.pid, signal) === false) return false;
      return true;
    } catch (error) {
      // ESRCH: the whole process group is already gone, so nothing remains to kill.
      if (error?.code === "ESRCH") return true;
      /* EPERM/invalid signal: fall back to a direct signal */
    }
  }
  try {
    return child.kill(signal) !== false;
  } catch {
    /* already gone */
    return false;
  }
}

/**
 * Bounded child execution with an independent hard deadline and SIGTERM ->
 * SIGKILL escalation. The child is spawned detached (POSIX) so process-group
 * kills also stop grandchildren that would otherwise hold stdio open; a child
 * that ignores SIGTERM is force-killed after `graceMs` and the promise always
 * settles even if its `close` event never fires.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{
 *   timeout?: number,
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   maxBuffer?: number,
 *   graceMs?: number,
 *   spawnImpl?: typeof spawn,
 *   killImpl?: typeof process.kill,
 * }} [options]
 * @returns {Promise<{ ok: boolean, code: number | string | null, stdout: string, stderr: string, timedOut: boolean, signal: string | null, error?: string }>}
 */
export function boundedExecAsync(
  bin,
  args,
  {
    timeout = 4000,
    cwd = os.homedir(),
    env = process.env,
    maxBuffer = 2 * 1024 * 1024,
    graceMs = DEFAULT_EXEC_GRACE_MS,
    spawnImpl = spawn,
    killImpl = process.kill,
  } = {},
) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let deadlineTimer = null;
    let killTimer = null;
    let child = null;
    let closeInfo = null;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const clearTimers = () => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (killTimer) clearTimeout(killTimer);
      deadlineTimer = null;
      killTimer = null;
    };

    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const finishImmediate = (result) => {
      if (settled) return;
      settle(result);
      clearTimers();
      unregisterBoundedChild(child);
    };

    const output = () => ({
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    });

    const boundedTimeout = Math.max(0, Number(timeout) || 0);
    const boundedGrace = Math.max(0, Number(graceMs) || 0);
    const boundedMaxBuffer = Math.max(1, Number(maxBuffer) || 2 * 1024 * 1024);

    try {
      child = spawnImpl(bin, args, {
        env,
        cwd,
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      settle({
        ok: false,
        code: typeof error?.code === "string" ? error.code : "ERROR",
        timedOut: false,
        signal: null,
        stdout: "",
        stderr: "",
        error: boundedErrorMessage(error) || "Failed to start process.",
      });
      return;
    }
    registerBoundedChild(child);

    const collect = (chunk, streamName) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (streamName === "stdout") {
        stdoutBytes += buf.length;
        stdoutChunks.push(buf);
        if (stdoutBytes > boundedMaxBuffer) {
          const killed = killExecTree(child, "SIGKILL", killImpl);
          const result = {
            ok: false,
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            timedOut: Boolean(timedOut),
            signal: "SIGKILL",
            ...output(),
            error: `stdout exceeded maxBuffer of ${boundedMaxBuffer} bytes`,
          };
          settle(result);
          clearTimers();
          if (killed) unregisterBoundedChild(child);
        }
      } else {
        stderrBytes += buf.length;
        stderrChunks.push(buf);
        if (stderrBytes > boundedMaxBuffer) {
          const killed = killExecTree(child, "SIGKILL", killImpl);
          const result = {
            ok: false,
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            timedOut: Boolean(timedOut),
            signal: "SIGKILL",
            ...output(),
            error: `stderr exceeded maxBuffer of ${boundedMaxBuffer} bytes`,
          };
          settle(result);
          clearTimers();
          if (killed) unregisterBoundedChild(child);
        }
      }
    };

    child.stdout?.on("data", (chunk) => collect(chunk, "stdout"));
    child.stderr?.on("data", (chunk) => collect(chunk, "stderr"));

    child.on("error", (error) => {
      if (settled) return;
      finishImmediate({
        ok: false,
        code: typeof error?.code === "string" ? error.code : "ERROR",
        timedOut: Boolean(timedOut),
        signal: null,
        ...output(),
        error: boundedErrorMessage(error) || "Failed to start process.",
      });
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      const numericCode = typeof code === "number" ? code : null;
      if (timedOut) {
        // S4: keep the SIGKILL grace timer armed even if the direct child closed
        // early; SIGTERM-trapping grandchildren in the group must still be killed.
        closeInfo = { code: numericCode, signal: signal || null };
        return;
      }
      finishImmediate({
        ok: numericCode === 0 && !signal,
        code: numericCode ?? (signal ? null : 0),
        timedOut: false,
        signal: signal || null,
        ...output(),
      });
    });

    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
      if (settled) return;
      timedOut = true;
      killExecTree(child, "SIGTERM", killImpl);
      killTimer = setTimeout(() => {
        killTimer = null;
        const groupKilled = killExecTree(child, "SIGKILL", killImpl);
        // Remove only after successful process-group SIGKILL delivery.
        if (groupKilled) unregisterBoundedChild(child);
        if (settled) return;
        // C7: report the real close code/signal when the child closed early;
        // never synthesize SIGTERM for a normal close.
        const code = closeInfo
          ? closeInfo.code ?? (closeInfo.signal ? null : 0)
          : null;
        const signal = closeInfo ? closeInfo.signal : "SIGKILL";
        settle({
          ok: false,
          code,
          timedOut: true,
          signal,
          ...output(),
          error: `Timed out after ${boundedTimeout}ms`,
        });
        clearTimers();
      }, boundedGrace);
    }, boundedTimeout);
  });
}

/**
 * Promise-shaped bounded exec, mirroring `bridge/server.mjs`'s `execAsync()`.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{ timeout?: number, cwd?: string }} [options]
 * @returns {Promise<{ ok: boolean, code: number | string | null, stdout: string, stderr: string, timedOut: boolean, signal: string | null, error?: string }>}
 */
function defaultExecAsync(bin, args, { timeout = 4000, cwd = os.homedir() } = {}) {
  return boundedExecAsync(bin, args, {
    timeout,
    cwd,
    env: process.env,
    maxBuffer: 2 * 1024 * 1024,
    graceMs: DEFAULT_EXEC_GRACE_MS,
  });
}

/**
 * Read the local browse relay bearer token (stored next to the relay state).
 * @returns {string}
 */
function defaultReadRelayToken() {
  const dataDirs = [
    process.env.OPENCODE_BROWSER_HOME ? path.join(process.env.OPENCODE_BROWSER_HOME, "browse") : "",
    process.env.OPENCODE_BROWSER_HOME || "",
    process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, "browse") : "",
    path.join(os.homedir(), ".local", "share", "browse"),
  ].filter(Boolean);
  for (const dir of dataDirs) {
    try {
      const file = path.join(dir, "relay-token");
      if (!existsSync(file)) continue;
      const token = readFileSync(file, "utf8").trim();
      if (token) return token;
    } catch {
      /* try the next candidate */
    }
  }
  return "";
}

/**
 * @param {string} url
 * @param {number} [timeoutMs]
 * @param {Record<string, string>} [headers]
 * @returns {Promise<{ reachable: boolean, status: number, text: string }>}
 */
async function defaultProbeHttp(url, timeoutMs = 1500, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      cache: "no-store",
      redirect: "manual",
      headers,
    });
    const text = await res.text().catch(() => "");
    return { reachable: res.status >= 200 && res.status < 500, status: res.status, text };
  } catch {
    return { reachable: false, status: 0, text: "" };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Stale-while-revalidate cache
// ---------------------------------------------------------------------------

/**
 * A single-flight TTL cache that never makes a reader wait for a stale refresh.
 *
 * Behaviour of `get()`:
 * - no data yet, or an explicit `force` after `minForceIntervalMs`: await the
 *   (deduplicated) fetch.
 * - fresh data: return it immediately.
 * - stale data: return it immediately and refresh once in the background, with
 *   background errors swallowed so they can never become unhandled rejections.
 * - `force` while younger than `minForceIntervalMs`: return cached data.
 *
 * @param {{
 *   ttlMs?: number,
 *   minForceIntervalMs?: number,
 *   fetcher: () => Promise<any> | any,
 *   now?: () => number,
 * }} options
 * @returns {{
 *   get: (options?: { force?: boolean }) => Promise<any>,
 *   invalidate: () => void,
 *   peek: () => any,
 * }}
 */
export function createStaleWhileRevalidateCache({
  ttlMs = DEFAULT_SETUP_TTL_MS,
  minForceIntervalMs = DEFAULT_MIN_FORCE_INTERVAL_MS,
  fetcher,
  now = () => Date.now(),
} = {}) {
  if (typeof fetcher !== "function") {
    throw new TypeError("createStaleWhileRevalidateCache requires a fetcher function");
  }

  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Number(ttlMs) : 0;
  const forceWindow = Number.isFinite(minForceIntervalMs) && minForceIntervalMs > 0 ? Number(minForceIntervalMs) : 0;

  let data = null;
  let at = 0;
  let hasValue = false;
  let inflight = null;
  let gen = 0;

  function age(nowMs = now()) {
    return hasValue ? Math.max(0, nowMs - at) : Infinity;
  }

  function startFetch() {
    if (inflight) return inflight;
    const startedGen = gen;
    const run = Promise.resolve()
      .then(() => fetcher())
      .then((value) => {
        if (gen === startedGen) {
          data = value;
          at = now();
          hasValue = true;
        }
        return value;
      })
      .finally(() => {
        if (inflight === run) inflight = null;
      });
    inflight = run;
    return run;
  }

  function refreshInBackground() {
    // Single-flight: a second stale read joins the refresh already running.
    if (inflight) return;
    startFetch().catch(() => {
      /* background refresh failures must never surface as unhandled rejections */
    });
  }

  /**
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<any>}
   */
  async function get({ force = false } = {}) {
    if (!hasValue) return startFetch();

    const currentAge = age();
    if (!force && currentAge < ttl) return data;
    if (!force) {
      // Stale: answer now, refresh behind the caller's back.
      refreshInBackground();
      return data;
    }
    if (currentAge < forceWindow) return data;
    return startFetch();
  }

  function invalidate() {
    gen += 1;
    data = null;
    at = 0;
    hasValue = false;
    inflight = null;
  }

  /**
   * Fresh cached value only. Past the TTL this returns `null` so callers fall
   * back to the normal stale-while-revalidate `get()` path instead of serving an
   * expired snapshot indefinitely.
   */
  function peek() {
    if (!hasValue) return null;
    return age() < ttl ? data : null;
  }

  return { get, invalidate, peek };
}

// ---------------------------------------------------------------------------
// Fast browse discoverer
// ---------------------------------------------------------------------------

/**
 * @param {string} relayUrl
 * @returns {string} the relay origin, e.g. `http://127.0.0.1:19988`
 */
function endpointFromUrl(relayUrl) {
  try {
    const url = new URL(relayUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "http://127.0.0.1:19988";
  }
}

/**
 * @param {unknown} value
 * @param {(entry: any) => any} map
 * @returns {any[]}
 */
function mapEntries(value, map) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (entry && typeof entry === "object") out.push(map(entry));
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {Array<{ id: any, name: any, connected: boolean, tabs: number }>}
 */
function normalizeBrowsers(value) {
  return mapEntries(value, (b) => {
    const tabs = Number(b.tabs ?? b.tabCount ?? (Array.isArray(b.tabList) ? b.tabList.length : 0));
    const entry = {
      id: b.id ?? b.browser ?? b.name ?? null,
      name: b.name ?? b.label ?? "",
      connected: Boolean(b.connected ?? b.ready ?? true),
      tabs: Number.isFinite(tabs) ? tabs : 0,
    };
    if (typeof b.driver === "string" && b.driver) entry.driver = b.driver;
    if (typeof b.protocol === "string" && b.protocol) entry.protocol = b.protocol;
    if (typeof b.transport === "string" && b.transport) entry.transport = b.transport;
    if (typeof b.default === "boolean") entry.default = b.default;
    if (typeof b.preferred === "boolean") entry.preferred = b.preferred;
    if (typeof b.version === "string" && b.version) entry.version = b.version;
    return entry;
  });
}

/**
 * True when a normalized browser entry describes a Firefox-family browser
 * (Firefox/Gecko/Zen, WebDriver BiDi, or the OpenCode Browse Firefox add-on).
 *
 * @param {any} browser
 * @returns {boolean}
 */
function isFirefoxBrowserEntry(browser) {
  if (!browser || typeof browser !== "object") return false;
  const protocol = String(browser.protocol || "").toLowerCase();
  const transport = String(browser.transport || "").toLowerCase();
  const driver = String(browser.driver || "").toLowerCase();
  const label = `${browser.id ?? ""} ${browser.name ?? ""}`.toLowerCase();
  if (protocol === "bidi") return true;
  if (/firefox|bidi|webext/.test(driver)) return true;
  if (/firefox|zen|gecko/.test(label)) return true;
  if (transport === "bidi" || transport === "webext") return true;
  return false;
}

/**
 * Pick the connected Firefox browser entry, preferring preferred/default.
 *
 * @param {any[]} browsers
 * @returns {any | null}
 */
function resolveFirefoxBrowser(browsers) {
  if (!Array.isArray(browsers)) return null;
  const connected = browsers.filter((b) => isFirefoxBrowserEntry(b) && b?.connected);
  if (connected.length === 0) return null;
  return (
    connected.find((b) => b.preferred === true) ||
    connected.find((b) => b.default === true) ||
    connected[0]
  );
}

/**
 * Derive the Firefox control transport: "bidi", "webext", or null.
 *
 * @param {any} browser
 * @returns {"bidi" | "webext" | null}
 */
function firefoxTransportFor(browser) {
  if (!browser || typeof browser !== "object") return null;
  const protocol = String(browser.protocol || "").toLowerCase();
  const transport = String(browser.transport || "").toLowerCase();
  const driver = String(browser.driver || "").toLowerCase();
  if (protocol === "webext" || transport === "webext" || /webext/.test(driver)) return "webext";
  if (protocol === "bidi" || transport === "bidi" || /bidi/.test(driver)) return "bidi";
  return null;
}

/**
 * @param {unknown} value
 * @returns {Array<{ id: any, url: string, title: string, lent: boolean, owner: string, lastUsed: string, busy: boolean }>}
 */
function normalizeTabs(value) {
  return mapEntries(value, (t) => ({
    id: t.tab ?? t.id ?? t.tabId ?? null,
    url: typeof t.url === "string" ? t.url : "",
    title: typeof t.title === "string" ? t.title : "",
    lent: Boolean(t.lent),
    owner: typeof t.owner === "string" ? t.owner : "",
    lastUsed: typeof t.lastUsed === "string" ? t.lastUsed : "",
    busy: Boolean(t.busy),
  }));
}

/**
 * @param {string} text
 * @returns {any | null}
 */
function parseRelayBody(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    // Some endpoints wrap the payload: `{ ok: true, browse: { ... } }`.
    if (parsed.browse && typeof parsed.browse === "object" && !Array.isArray(parsed.browse)) {
      return parsed.browse;
    }
    return parsed;
  }
  return null;
}

/**
 * Does this relay payload actually describe the browser/relay state? Accepts
 * both the nested shape (`{ relay, extension: { connected, browsers }, tabs }`)
 * and the flat shape (`{ connected, browsers, tabs }`).
 *
 * @param {any} relay
 * @returns {boolean}
 */
function relayHasShape(relay) {
  if (!relay || typeof relay !== "object") return false;
  if (Array.isArray(relay.tabs)) return true;
  if (Array.isArray(relay.targets)) return true;
  if (Array.isArray(relay.browsers)) return true;
  if (relay.extension && typeof relay.extension === "object" && !Array.isArray(relay.extension)) {
    return true;
  }
  return false;
}

/**
 * Flatten a relay payload (from HTTP or from `browse status --json`) into the
 * canonical fields used by the `/api/browse/status` payload.
 *
 * @param {any} relay
 * @returns {{
 *   endpoint: string,
 *   version: string | null,
 *   extensionConnected: boolean,
 *   browsers: any[],
 *   tabs: any[],
 * } | null}
 */
function readRelayFields(relay) {
  if (!relay || typeof relay !== "object") return null;
  const nested = relay.relay && typeof relay.relay === "object" ? relay.relay : {};
  const extension = relay.extension && typeof relay.extension === "object" ? relay.extension : {};

  const browsers = normalizeBrowsers(Array.isArray(relay.browsers) ? relay.browsers : extension.browsers);
  const tabs = normalizeTabs(
    Array.isArray(relay.tabs)
      ? relay.tabs
      : Array.isArray(relay.targets)
        ? relay.targets
        : Array.isArray(relay.tabList)
          ? relay.tabList
          : Array.isArray(extension.tabs)
            ? extension.tabs
            : [],
  );

  return {
    endpoint:
      (typeof nested.endpoint === "string" && nested.endpoint) ||
      (typeof relay.endpoint === "string" && relay.endpoint) ||
      "",
    version: nested.version || relay.version || null,
    extensionConnected: Boolean(extension.connected ?? relay.connected ?? relay.extensionConnected),
    browsers,
    tabs,
  };
}

/**
 * CLI-derived setup metadata, from `browse status --json`.
 *
 * @param {any} parsed
 * @param {string | null} executable
 * @returns {{ installed: boolean, version: string | null, executable: string | null, configuredAgents: any[], relayEndpoint: string, nextStep: string | null }}
 */
function setupFromCli(parsed, executable) {
  return {
    installed: Boolean(parsed?.setup?.installed ?? Boolean(executable)),
    version: parsed?.setup?.version || parsed?.relay?.version || null,
    executable: parsed?.setup?.executable || executable || null,
    configuredAgents: Array.isArray(parsed?.setup?.agents) ? parsed.setup.agents : [],
    relayEndpoint:
      (typeof parsed?.relay?.endpoint === "string" && parsed.relay.endpoint) || "",
    nextStep: parsed?.nextStep || null,
  };
}

/**
 * @param {{
 *   setupMeta: any,
 *   relayInfo: ReturnType<typeof readRelayFields> | null,
 *   relayRunning: boolean,
 *   fallbackEndpoint: string,
 * }} parts
 * @returns the exact `browse` payload shape used by `bridge/server.mjs`.
 */
function buildBrowsePayload({ setupMeta, relayInfo, relayRunning, fallbackEndpoint }) {
  const meta = setupMeta && typeof setupMeta === "object" ? setupMeta : {};
  const installed = meta.installed !== undefined ? Boolean(meta.installed) : false;
  const browsers = relayInfo?.browsers ?? [];
  const firefoxBrowser = resolveFirefoxBrowser(browsers);

  return {
    installed,
    version: meta.version || relayInfo?.version || null,
    executable: meta.executable ?? null,
    relayRunning: Boolean(relayInfo?.endpoint || relayRunning),
    relayEndpoint: relayInfo?.endpoint || meta.relayEndpoint || fallbackEndpoint,
    extensionConnected: Boolean(relayInfo?.extensionConnected),
    browsers,
    firefoxBrowser,
    firefoxConnected: Boolean(firefoxBrowser?.connected),
    firefoxTransport: firefoxTransportFor(firefoxBrowser),
    tabs: relayInfo?.tabs ?? [],
    configuredAgents: Array.isArray(meta.configuredAgents) ? meta.configuredAgents : [],
    nextStep: meta.nextStep ?? null,
  };
}

/**
 * Create the fast `/api/browse/status` discoverer.
 *
 * The side panel polls every 1-4 seconds, so:
 * - a poll with no `includeCliSetup`/`forceCli` probes the relay over HTTP and
 *   answers from cached CLI metadata; `browse status --json` is only spawned
 *   when the relay cannot be read at all (and the binary exists);
 * - `/api/discover` and `/api/browse/configure` pass `includeCliSetup`/`forceCli`
 *   and get fresh CLI setup data, cached for `setupTtlMs`.
 *
 * @param {{
 *   relayUrl?: string,
 *   probeHttp?: (url: string, timeoutMs?: number, headers?: Record<string, string>) => Promise<{ reachable: boolean, status?: number, text?: string }>,
 *   readRelayToken?: () => string,
 *   findBinary?: (names: string[]) => string | null,
 *   execAsync?: (bin: string, args: string[], options?: { timeout?: number }) => Promise<{ ok: boolean, stdout?: string, stderr?: string }>,
 *   setupTtlMs?: number,
 *   now?: () => number,
 * }} options
 * @returns {{
 *   discover: (options?: { includeCliSetup?: boolean, forceCli?: boolean }) => Promise<any>,
 *   invalidateSetup: () => void,
 * }}
 */
export function createFastBrowseDiscoverer({
  relayUrl = DEFAULT_RELAY_URL,
  probeHttp = defaultProbeHttp,
  readRelayToken = defaultReadRelayToken,
  findBinary = defaultFindBinary,
  execAsync = defaultExecAsync,
  setupTtlMs = DEFAULT_SETUP_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const ttl = Number.isFinite(setupTtlMs) && setupTtlMs > 0 ? Number(setupTtlMs) : 0;
  const fallbackEndpoint = endpointFromUrl(relayUrl);

  function relayStatusUrls() {
    const urls = [relayUrl];
    try {
      const parsed = new URL(relayUrl);
      // Current browse relays expose `/extension/status`; older builds used `/status`.
      if (parsed.pathname === "/extension/status") {
        parsed.pathname = "/status";
        urls.push(parsed.toString());
      }
    } catch {
      /* keep the configured URL only */
    }
    return urls;
  }

  function relayAuthHeaders() {
    let token = "";
    try {
      token = String(readRelayToken?.() || "").trim();
    } catch {
      token = "";
    }
    if (!token) return {};
    try {
      const host = new URL(relayUrl).hostname.toLowerCase();
      const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
      if (!loopback) return {};
    } catch {
      return {};
    }
    return { Authorization: `Bearer ${token}` };
  }

  let setup = null; // { at, meta, relay }
  let setupInflight = null;
  let setupGen = 0;

  function binary() {
    try {
      return findBinary(BROWSE_BINARIES) || null;
    } catch {
      return null;
    }
  }

  async function probeRelay() {
    const headers = relayAuthHeaders();
    let reachable = false;
    for (const url of relayStatusUrls()) {
      let res = null;
      try {
        res = await probeHttp(url, 800, headers);
      } catch {
        res = null;
      }
      if (res?.reachable) reachable = true;
      const relay = res?.reachable ? parseRelayBody(res?.text) : null;
      if (relayHasShape(relay)) return { reachable: true, relay };
      if (res?.status === 401 || res?.status === 403) break;
    }
    return { reachable, relay: null };
  }

  /**
   * Spawn `browse status --json` once and normalise the result.
   *
   * @param {string | null} executable
   */
  async function runCli(executable) {
    if (!executable) {
      return {
        meta: {
          installed: false,
          version: null,
          executable: null,
          configuredAgents: [],
          relayEndpoint: "",
          nextStep: NOT_INSTALLED_NEXT_STEP,
        },
        relay: null,
      };
    }
    let res = null;
    try {
      res = await execAsync(executable, ["status", "--json"], { timeout: 5000 });
    } catch {
      res = null;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(String(res?.stdout || ""));
    } catch {
      parsed = null;
    }
    return { meta: setupFromCli(parsed, executable), relay: readRelayFields(parsed) };
  }

  /**
   * Cached, single-flight CLI setup. Runs the CLI only when the cache is cold,
   * older than `setupTtlMs`, or explicitly forced.
   *
   * @param {{ force?: boolean, executable: string | null }} options
   */
  async function ensureSetup({ force = false, executable }) {
    if (!force && setup && now() - setup.at < ttl) return setup;
    if (setupInflight) return setupInflight;

    const gen = setupGen;
    const inflight = (async () => {
      const fresh = await runCli(executable);
      const entry = { at: now(), meta: fresh.meta, relay: fresh.relay };
      if (gen === setupGen) setup = entry;
      return entry;
    })().finally(() => {
      if (setupInflight === inflight) setupInflight = null;
    });
    setupInflight = inflight;
    return inflight;
  }

  function cachedMeta(executable) {
    if (setup?.meta) return setup.meta;
    return {
      installed: Boolean(executable),
      version: null,
      executable: executable || null,
      configuredAgents: [],
      relayEndpoint: "",
      nextStep: executable ? null : NOT_INSTALLED_NEXT_STEP,
    };
  }

  /**
   * @param {{ includeCliSetup?: boolean, forceCli?: boolean }} [options]
   */
  async function discover({ includeCliSetup = false, forceCli = false } = {}) {
    const probe = await probeRelay();
    const liveRelay = relayHasShape(probe.relay) ? readRelayFields(probe.relay) : null;
    const executable = binary();

    // Fast path: the side panel's 1-4s poll. No `browse status --json` spawn
    // unless the relay is unreadable and the CLI actually exists.
    if (!includeCliSetup && !forceCli) {
      if (liveRelay) {
        return buildBrowsePayload({
          setupMeta: cachedMeta(executable),
          relayInfo: liveRelay,
          relayRunning: true,
          fallbackEndpoint,
        });
      }
      if (!executable) {
        return buildBrowsePayload({
          setupMeta: cachedMeta(null),
          relayInfo: null,
          relayRunning: probe.reachable,
          fallbackEndpoint,
        });
      }
      const entry = await ensureSetup({ force: false, executable });
      return buildBrowsePayload({
        setupMeta: entry.meta,
        relayInfo: entry.relay,
        relayRunning: probe.reachable,
        fallbackEndpoint,
      });
    }

    // Full path (`/api/discover`, `/api/browse/configure`): cached setup merged
    // with a live relay probe, refreshed at most once per `setupTtlMs`.
    if (!executable) {
      return buildBrowsePayload({
        setupMeta: cachedMeta(null),
        relayInfo: liveRelay,
        relayRunning: probe.reachable,
        fallbackEndpoint,
      });
    }

    const entry = await ensureSetup({ force: forceCli, executable });
    return buildBrowsePayload({
      setupMeta: entry.meta,
      relayInfo: liveRelay || entry.relay,
      relayRunning: probe.reachable || Boolean(entry.relay?.endpoint),
      fallbackEndpoint,
    });
  }

  function invalidateSetup() {
    setupGen += 1;
    setup = null;
    setupInflight = null;
  }

  return { discover, invalidateSetup };
}
