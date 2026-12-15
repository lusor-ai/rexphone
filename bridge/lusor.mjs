import { randomUUID } from "node:crypto";

export const USER_AGENT = "lusor-rex/0.1.0";
export const UTM = "utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones";
export const PHONES_URL = `https://app.lusor.ai/phones?${UTM}`;
export const API_KEYS_URL = `https://app.lusor.ai/settings/api-keys?${UTM}`;
export const PRODUCTION_API = "https://api.lusor.ai";

const CALL_MS = 20_000;
const TURN_MS = 55_000;
const POLL_MS = 800;
export const PNG_MAX_BYTES = 25 * 1024 * 1024;
const DATA_PNG_PREFIX = "data:image/png;base64,";
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const DIRECT_FIELDS = {
  tap: { x: "coord", y: "coord" },
  swipe: { startX: "coord", startY: "coord", endX: "coord", endY: "coord", durationMs: "duration" },
  type: { text: "text" },
  key: { key: "key" },
  back: {},
  home: {},
  recent: {},
  wait: { ms: "wait" },
  state: {},
  screenshot: {},
};

const DIRECT_KEYS = new Set([
  "Enter", "Backspace", "Tab", "Escape",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Search",
]);

export class LusorRefusal extends Error {}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function tagAppUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname === "app.lusor.ai") {
    url.searchParams.set("utm_source", "rex");
    url.searchParams.set("utm_medium", "integration");
    url.searchParams.set("utm_campaign", "lusor-phones");
  }
  return url.href;
}

export function resolveApiOrigin(raw = process.env.LUSOR_API_URL) {
  const input = nonEmpty(raw) || PRODUCTION_API;
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new LusorRefusal("LUSOR_API_URL is not a valid URL");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  const bare = !url.username && !url.password && !url.search && !url.hash && url.pathname === "/";
  if (!bare || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
    throw new LusorRefusal("LUSOR_API_URL must be an https:// origin, or http:// on this computer, with no path, credentials, query, or fragment");
  }
  return url.origin;
}

function getApiKey(override) {
  const key = nonEmpty(override ?? process.env.LUSOR_API_KEY);
  if (!key) throw new LusorRefusal("Set LUSOR_API_KEY in your shell to reach Lusor Cloud");
  return key;
}

export async function apiRequest(method, path, body, options = {}) {
  const origin = resolveApiOrigin(options.apiUrl);
  const headers = {
    "X-Api-Key": getApiKey(options.apiKey),
    "User-Agent": USER_AGENT,
    Accept: "application/json",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Idempotency-Key"] = randomUUID();
  }
  const response = await fetch(`${origin}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? CALL_MS),
  });
  const raw = await response.text();
  let json;
  try {
    json = raw ? JSON.parse(raw) : {};
  } catch {
    json = undefined;
  }
  if (!response.ok) {
    const code = nonEmpty(json?.error) ?? `http_${response.status}`;
    const detail = nonEmpty(json?.message);
    throw Object.assign(new Error(detail ? `${code}: ${detail.slice(0, 300)}` : code), { status: response.status });
  }
  if (!json || typeof json !== "object") {
    throw new Error(`unexpected_response: ${method} ${path} did not return a JSON object`);
  }
  return json;
}

export function normalizeCloudDevice(d) {
  if (!d || typeof d !== "object" || !ID_RE.test(String(d.id ?? ""))) return null;
  const tier = d.tier === "cloud_managed" ? "cloud" : "paired";
  const connected = d.connected === true;
  return {
    key: `cloud:${d.id}`,
    route: "cloud",
    platform: nonEmpty(d.platform)?.toLowerCase() === "ios" ? "ios" : "android",
    tier,
    link: tier,
    name: nonEmpty(d.name) ?? d.id,
    detail: d.id,
    ready: connected,
    connected,
    state: connected ? "Online" : "Offline",
    id: d.id,
  };
}

export async function listCloudDevices(options = {}) {
  if (!nonEmpty(options.apiKey ?? process.env.LUSOR_API_KEY)) {
    return { status: "no_key", devices: [], error: null };
  }
  try {
    const listed = await apiRequest("GET", "/v1/devices", undefined, options);
    const devices = (Array.isArray(listed.data) ? listed.data : [])
      .map(normalizeCloudDevice)
      .filter(Boolean);
    return { status: "ok", devices, error: null };
  } catch (error) {
    return { status: "error", devices: [], error: formatLusorError(error) };
  }
}

export function validateDirectActions(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > 20) {
    throw new LusorRefusal("send between 1 and 20 actions");
  }
  return list.map((action) => {
    const fields = DIRECT_FIELDS[action?.type];
    if (!fields) throw new LusorRefusal(`unknown action ${JSON.stringify(action?.type)}`);
    const out = { type: action.type };
    for (const [name, kind] of Object.entries(fields)) {
      const v = action[name];
      if (v === undefined && kind === "duration") continue;
      const valid = kind === "text" ? typeof v === "string" && v.length >= 1 && v.length <= 8192
        : kind === "key" ? DIRECT_KEYS.has(v)
        : kind === "coord" ? Number.isFinite(v) && v >= 0
        : kind === "wait" ? Number.isInteger(v) && v >= 1 && v <= 30_000
        : Number.isInteger(v) && v >= 1 && v <= 60_000;
      if (!valid) throw new LusorRefusal(`${action.type}.${name} is out of range`);
      out[name] = kind === "coord" ? Math.round(v) : v;
    }
    return out;
  });
}

function pngDimensions(bytes) {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

export async function readBoundedBytes(response, maxBytes = PNG_MAX_BYTES, onLimit = null) {
  const clHeader = response.headers.get("content-length");
  if (clHeader !== null && clHeader !== "") {
    const contentLength = Number(clHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      if (onLimit) onLimit();
      await response.body?.cancel?.().catch(() => {});
      throw new Error("screenshot exceeds size limit");
    }
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        if (onLimit) onLimit();
        await reader.cancel().catch(() => {});
        throw new Error("screenshot exceeds size limit");
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return Buffer.concat(chunks, total);
}

export async function fetchPngBuffer(link, { maxBytes = PNG_MAX_BYTES, fetchImpl = fetch } = {}) {
  let bytes;
  if (typeof link === "string" && link.startsWith(DATA_PNG_PREFIX)) {
    const b64 = link.slice(DATA_PNG_PREFIX.length);
    const maxBase64Len = Math.ceil((maxBytes * 4) / 3) + 16;
    if (b64.length > maxBase64Len) {
      throw new Error("screenshot exceeds size limit");
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      throw new Error("screenshot payload is not a valid PNG");
    }
    bytes = Buffer.from(b64, "base64");
    if (bytes.length > maxBytes) {
      throw new Error("screenshot exceeds size limit");
    }
  } else {
    const url = new URL(link);
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new Error("screenshot link must be a plain https:// URL");
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(CALL_MS)]);
    const response = await fetchImpl(url, {
      headers: { "User-Agent": USER_AGENT },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`screenshot download returned ${response.status}`);
    }
    bytes = await readBoundedBytes(response, maxBytes, () => controller.abort());
  }
  const size = bytes.length <= maxBytes ? pngDimensions(bytes) : null;
  if (!size) throw new Error("screenshot payload is not a valid PNG");
  return { png: bytes, image: size };
}

function parseOutput(output) {
  try {
    const parsed = JSON.parse(output ?? "null");
    return Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
  } catch {
    return [];
  }
}

function validDims(width, height) {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
}

async function waitForTurn(id, options) {
  const deadline = Date.now() + TURN_MS;
  for (;;) {
    const status = await apiRequest("GET", `/v1/interact/${encodeURIComponent(id)}`, undefined, options);
    if (status.status !== "processing" || Date.now() > deadline) return status;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export async function runCloudTurn({ deviceId, taskId = null, actions, apiKey, apiUrl }) {
  if (!ID_RE.test(deviceId ?? "")) throw new LusorRefusal("invalid Lusor device id");
  if (taskId !== null && !ID_RE.test(taskId)) throw new LusorRefusal("invalid Lusor task id");
  const direct = validateDirectActions(actions);
  const options = { apiKey, apiUrl };

  let id = taskId;
  let liveViewUrl = null;
  if (id) {
    try {
      await apiRequest("POST", `/v1/interact/${encodeURIComponent(id)}`, { direct }, options);
    } catch (error) {
      if (error.status !== 404 && error.status !== 410) throw error;
      id = null;
    }
  }
  if (!id) {
    const started = await apiRequest("POST", "/v1/interact", { device: deviceId, direct }, options);
    id = nonEmpty(started.id);
    if (!id || !ID_RE.test(id)) throw new Error("unexpected_response: interact started without a task id");
    liveViewUrl = tagAppUrl(nonEmpty(started.liveViewUrl));
  }

  const status = await waitForTurn(id, options);
  if (status.status === "processing") {
    return { ok: false, taskId: id, liveViewUrl, screen: null, png: null, image: null, error: "Phone is still busy. Refresh in a moment." };
  }
  if (status.status !== "completed") {
    return { ok: false, taskId: id, liveViewUrl, screen: null, png: null, image: null, error: nonEmpty(status.error) ?? `Turn ended as ${status.status}.` };
  }

  const results = parseOutput(status.output);
  const state = results.findLast((r) => r?.type === "state");
  const shot = results.findLast((r) => r?.type === "screenshot");
  const captured = nonEmpty(shot?.screenshot) ? await fetchPngBuffer(shot.screenshot) : null;
  return {
    ok: true,
    taskId: id,
    liveViewUrl: liveViewUrl ?? tagAppUrl(nonEmpty(status.liveViewUrl)),
    screen: validDims(state?.screenWidth, state?.screenHeight),
    png: captured?.png ?? null,
    image: captured?.image ?? null,
    error: null,
  };
}

export function formatLusorError(error) {
  if (error instanceof LusorRefusal) return error.message;
  if (error?.name === "TimeoutError") return "Lusor API timed out.";
  if (error?.status === 401) return "Lusor rejected LUSOR_API_KEY. Create a new key in the Lusor app and export it in your shell.";
  const cause = error?.cause?.code ?? error?.cause?.message;
  return `${error?.message ?? error}${cause ? ` (${cause})` : ""}`;
}
