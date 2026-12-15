import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { API_KEYS_URL, PHONES_URL, listCloudDevices } from "./lusor.mjs";

export const DEFAULT_WDA_URL = "http://127.0.0.1:8100";

const ADB_STATES = {
  device: "Ready",
  unauthorized: "Allow debugging on the phone",
  offline: "Offline",
  authorizing: "Authorizing",
};

const LINK_LABELS = {
  usb: "USB",
  wifi: "Wi-Fi",
  emulator: "Emulator",
  tunnel: "Tunnel",
  simulator: "Simulator",
  cloud: "Lusor Cloud Phone",
  paired: "Paired phone",
};

const PLATFORMS = { android: "Android", ios: "iPhone" };

function isExecutable(path) {
  if (!path) return false;
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findAdb() {
  const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, "adb");
    if (isExecutable(candidate)) return candidate;
  }
  const sdkRoots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), "Library/Android/sdk"),
    join(homedir(), "Android/Sdk"),
  ].filter(Boolean);
  for (const root of sdkRoots) {
    const candidate = join(root, "platform-tools", "adb");
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export function androidLink(serial) {
  if (/^emulator-\d+$/.test(serial)) return "emulator";
  if (/:\d+$/.test(serial) || serial.includes("._adb-tls-")) return "wifi";
  return "usb";
}

export function parseAndroidDevices(stdout, adb) {
  return stdout.split("\n").flatMap((line) => {
    const [serial, state, ...rest] = line.trim().split(/\s+/);
    if (!serial || !state || serial === "List" || serial.startsWith("*") || !/^[\w.:@%-]+$/.test(serial)) {
      return [];
    }
    const model = rest.find((part) => part.startsWith("model:"))?.slice(6).replaceAll("_", " ");
    return [{
      key: `adb:${serial}`,
      route: "adb",
      platform: "android",
      link: androidLink(serial),
      name: model || serial,
      detail: serial,
      ready: state === "device",
      state: ADB_STATES[state] ?? state,
      serial,
      adb,
    }];
  });
}

export function normalizeWdaUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    return null;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function isValidWdaUdid(raw) {
  return typeof raw === "string" && raw.length > 0 && !/[\x00-\x20\x7f?#]/.test(raw);
}

export function parseWdaStatus(url, status) {
  const value = status?.value;
  const ios = value?.ios && typeof value.ios === "object" ? value.ios : null;
  if (!value || value.ready !== true || !ios) return null;
  const parsed = new URL(url);
  const host = parsed.hostname;
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  const version = typeof value.os?.version === "string" ? value.os.version : null;
  const rawUdid = typeof value.udid === "string" && value.udid.trim()
    ? value.udid.trim()
    : typeof ios.udid === "string" && ios.udid.trim()
      ? ios.udid.trim()
      : null;
  const udid = isValidWdaUdid(rawUdid) ? rawUdid : null;
  const isSim = Boolean(ios.simulatorVersion);
  const link = isSim ? "simulator" : loopback ? "usb" : "tunnel";
  return {
    key: `wda:${url}`,
    route: "wda",
    platform: "ios",
    link,
    name: version ? `iPhone (iOS ${version})` : "iPhone",
    detail: url.replace(/^https?:\/\//, ""),
    ready: true,
    state: "Ready",
    url,
    ...(udid ? { udid } : {}),
  };
}

export function formatPhoneLabel(phone) {
  return `${PLATFORMS[phone.platform] ?? phone.platform} · ${LINK_LABELS[phone.link] ?? phone.link}`;
}

export function discoverAndroid(adbPath = findAdb()) {
  if (!adbPath) return Promise.resolve({ adb: null, phones: [] });
  return new Promise((resolve) => {
    execFile(adbPath, ["devices", "-l"], { encoding: "utf8", timeout: 5_000 }, (error, stdout) => {
      if (error) {
        resolve({ adb: adbPath, phones: [] });
        return;
      }
      resolve({ adb: adbPath, phones: parseAndroidDevices(stdout ?? "", adbPath) });
    });
  });
}

export async function probeWda(rawUrl) {
  const url = normalizeWdaUrl(rawUrl);
  if (!url) return null;
  try {
    const response = await fetch(`${url}/status`, {
      redirect: "error",
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return null;
    const json = await response.json();
    return parseWdaStatus(url, json);
  } catch {
    return null;
  }
}

export async function discoverWda(extraUrls = []) {
  const candidates = [];
  for (const raw of [process.env.LUSOR_WDA_URL, DEFAULT_WDA_URL, ...extraUrls]) {
    const normalized = normalizeWdaUrl(raw);
    if (normalized && !candidates.includes(normalized)) candidates.push(normalized);
  }
  const found = await Promise.all(candidates.map(probeWda));
  return { checked: candidates, phones: found.filter(Boolean) };
}

export async function discoverAll({ includeCloud = true, wdaUrls = [] } = {}) {
  const [android, wda, cloud] = await Promise.all([
    discoverAndroid(),
    discoverWda(wdaUrls),
    includeCloud ? listCloudDevices() : Promise.resolve({ status: "skipped", devices: [], error: null }),
  ]);
  const phones = [...android.phones, ...wda.phones, ...cloud.devices];
  return {
    phones,
    adb: android.adb,
    wdaChecked: wda.checked,
    cloud: { status: cloud.status, error: cloud.error },
    urls: { phones: PHONES_URL, apiKeys: API_KEYS_URL },
  };
}

export function matchPhone(phones, selector) {
  if (!selector) {
    return phones.find((p) => p.route !== "cloud" && p.ready)
      ?? phones.find((p) => p.ready)
      ?? phones[0]
      ?? null;
  }
  const exact = phones.find((p) =>
    p.key === selector || p.serial === selector || p.udid === selector || p.id === selector || p.url === selector);
  if (exact) return exact;
  const lower = selector.toLowerCase();
  const matches = phones.filter((p) =>
    p.name.toLowerCase().includes(lower) || p.detail.toLowerCase().includes(lower));
  return matches.length === 1 ? matches[0] : null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const wdaUrls = [];
  let includeCloud = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--wda-url" && args[i + 1]) {
      wdaUrls.push(args[++i]);
    } else if (args[i].startsWith("--wda-url=")) {
      wdaUrls.push(args[i].slice(10));
    } else if (args[i] === "--local-only") {
      includeCloud = false;
    }
  }
  const result = await discoverAll({ includeCloud, wdaUrls });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
