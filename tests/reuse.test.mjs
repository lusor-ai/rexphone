import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REX_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REX_ROOT, "bin/rexphone");

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function wdaUdidTarget(udid, url) {
  return `device:wda-udid-sha256:${sha256Hex(`${udid}\n${url}`)}`;
}

function sanitizeUrl(raw) {
  const url = new URL(raw);
  if (url.searchParams.has("token")) {
    url.searchParams.delete("token");
  }
  return url.toString();
}

function isLocalDeviceTarget(raw) {
  return raw.startsWith("device:adb:") || raw.startsWith("device:wda:") || raw.startsWith("device:wda-udid-sha256:");
}

function isValidDeviceTarget(raw) {
  if (typeof raw !== "string" || !raw) return false;
  if (/[\x00-\x20\x7f?#]/.test(raw)) return false;
  if (raw.startsWith("device:adb:")) return raw.length > "device:adb:".length;
  if (raw.startsWith("device:cloud:")) return raw.length > "device:cloud:".length;
  if (raw.startsWith("device:wda-udid-sha256:")) {
    return /^[0-9a-f]{64}$/.test(raw.slice("device:wda-udid-sha256:".length));
  }
  if (raw.startsWith("device:wda:")) {
    try {
      const parsed = new URL(raw.slice("device:wda:".length));
      return (parsed.protocol === "http:" || parsed.protocol === "https:")
        && Boolean(parsed.host)
        && !parsed.username
        && !parsed.password
        && !parsed.search
        && !parsed.hash;
    } catch {
      return false;
    }
  }
  return false;
}

async function createMockWdaRunner(t, initialStatus) {
  let currentStatus = initialStatus;
  let statusCalls = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/status") {
      statusCalls++;
      const payload = typeof currentStatus === "function" ? currentStatus() : currentStatus;
      if (!payload) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ value: { ready: false } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.method === "POST" && req.url === "/state") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ device_context: { screen_bounds: { width: 393, height: 852 } } }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    setStatus(next) { currentStatus = next; },
    getStatusCalls: () => statusCalls,
  };
}

function findBridgePid(holderPid) {
  const out = execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" });
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const args = match[3];
    if (ppid === holderPid && args.includes("server.mjs")) {
      return pid;
    }
  }
  return null;
}

function makeInstalledLayout(t) {
  const root = mkTmpDir(t, "rexphone-installed-");
  const resources = path.join(root, "RexPhone.app", "Contents", "Resources");
  fs.mkdirSync(path.join(resources, "bridge"), { recursive: true });
  for (const binName of ["rexphone", "rexphone-pane"]) {
    const dest = path.join(resources, binName);
    fs.copyFileSync(path.join(REX_ROOT, "bin", binName), dest);
    fs.chmodSync(dest, 0o755);
  }
  for (const entry of fs.readdirSync(path.join(REX_ROOT, "bridge"))) {
    fs.copyFileSync(path.join(REX_ROOT, "bridge", entry), path.join(resources, "bridge", entry));
  }
  return {
    resources,
    cliBin: path.join(resources, "rexphone"),
  };
}

function mkTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitUntil(predicate, timeoutMs = 6_000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

function makeFakeAdb(dir, serials) {
  const binDir = path.join(dir, "fake-adb-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const lines = serials.map((s) => `${s} device product:sdk model:Pixel_${s.replace(/[^A-Za-z0-9]/g, "_")}`);
  const adbPath = path.join(binDir, "adb");
  fs.writeFileSync(
    adbPath,
    `#!/bin/sh
case "$*" in
  *"devices -l"*)
    printf 'List of devices attached\\n'
    ${lines.map((l) => `printf '%s\\n' '${l}'`).join("\n    ")}
    exit 0
    ;;
  *"wm size"*)
    printf 'Physical size: 1080x2400\\n'
    exit 0
    ;;
  *"screencap"*)
    exit 1
    ;;
  *)
    exit 0
    ;;
esac
`,
    { mode: 0o755 },
  );
  return binDir;
}

async function createMockCloudApi(t, devices) {
  let deviceListCalls = 0;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/devices") {
      deviceListCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: devices }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "task-1", status: "completed", output: "[]" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    getDeviceListCalls: () => deviceListCalls,
    resetDeviceListCalls: () => { deviceListCalls = 0; },
  };
}

async function createHarness(t, options = {}) {
  const work = mkTmpDir(t, "rexphone-reuse-");
  const homeDir = path.join(work, "home");
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const authToken = "c".repeat(64);
  fs.writeFileSync(path.join(homeDir, "token"), authToken, { mode: 0o600 });

  const panes = new Map();
  const closedIds = new Set();
  const holders = new Map();
  const seenBridgeTokens = new Set();
  const seenControlUrls = new Map();
  const postPanesEvents = [];
  const updateEvents = [];
  const closeEvents = [];
  const rexCloseEvents = [];
  let blockSeq = 0;
  let preflightGate = null;
  let postDelayByTarget = new Map();
  let getPanesHook = null;
  const cliBin = options.cliBin ?? CLI_BIN;

  const paneInfo = (p) => ({
    blockId: p.id,
    sessionId: p.session,
    title: p.title,
    url: sanitizeUrl(p.url),
    visible: true,
    loading: false,
    reuseKey: p.reuseKey ?? null,
    hasControl: Boolean(p.controlUrl),
    target: p.target,
    error: null,
  });

  const appServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = rawBody.trim() ? JSON.parse(rawBody) : {};

    const send = (status, payload) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (req.headers["x-rexphone-token"] !== authToken) {
      return send(401, { error: "missing or invalid X-RexPhone-Token header" });
    }

    if (req.method === "GET" && req.url === "/health") {
      return send(200, { ok: true, panes: panes.size, version: "0.1.0" });
    }

    if (req.method === "GET" && req.url === "/panes") {
      if (getPanesHook) {
        await getPanesHook();
      }
      if (preflightGate && preflightGate.remaining > 0) {
        preflightGate.remaining--;
        if (preflightGate.remaining === 0) {
          preflightGate.resolve();
        } else {
          await preflightGate.promise;
        }
      }
      return send(200, { panes: [...panes.values()].map(paneInfo) });
    }

    if (req.method === "POST" && req.url === "/panes") {
      if (body.controlToken) seenBridgeTokens.add(body.controlToken);
      if (body.blockId && body.controlUrl) seenControlUrls.set(body.blockId, body.controlUrl);
      const delayMs = postDelayByTarget.get(body.target) ?? 0;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (body.blockId && closedIds.has(body.blockId)) {
        return send(410, { closed: true, blockId: body.blockId, error: "pane was closed" });
      }
      if (typeof body.url !== "string" || !/^https?:\/\//.test(body.url)) {
        return send(400, { error: "url must be a valid http:// or https:// URL" });
      }
      const localOnly = body.localOnly === true;
      const hasControl = typeof body.controlUrl === "string" && body.controlUrl.length > 0;
      let target;
      if (hasControl) {
        if (body.target) {
          if (!isValidDeviceTarget(body.target)) return send(400, { error: "invalid device target" });
          target = body.target;
        } else {
          target = `control-sha256:${sha256Hex(body.controlUrl)}`;
        }
        if (localOnly && !isLocalDeviceTarget(target)) {
          return send(400, { error: "local-only request cannot bind to a non-local target" });
        }
      } else {
        if (localOnly) return send(400, { error: "local-only request cannot open a URL pane" });
        const expected = `url-sha256:${sha256Hex(body.url)}`;
        if (body.target && body.target !== expected) return send(400, { error: "url target does not match url" });
        target = expected;
      }

      const reuseKey = typeof body.reuseKey === "string" && body.reuseKey ? body.reuseKey : null;
      if (reuseKey) {
        const existing = [...panes.values()].find((p) => p.reuseKey === reuseKey);
        if (existing) {
          if (existing.id === body.blockId) {
            if (existing.controlUrl && existing.target !== target) {
              postPanesEvents.push({ blockId: body.blockId, status: 409, existing: existing.id, target });
              return send(409, {
                conflict: true,
                existingBlockId: existing.id,
                reuseKey,
                error: `pane "${existing.id}" is already bound to a different target`,
              });
            }
            existing.url = body.url;
            existing.title = body.title || existing.title;
            existing.controlUrl = hasControl ? body.controlUrl : null;
            existing.target = target;
            postPanesEvents.push({ blockId: body.blockId, status: 200, reused: true, resolved: existing.id, target });
            return send(200, { ...paneInfo(existing), reused: true });
          }
          const localOk = !localOnly || isLocalDeviceTarget(existing.target);
          if (existing.target === target && localOk) {
            postPanesEvents.push({ blockId: body.blockId, status: 200, reused: true, resolved: existing.id, target });
            return send(200, { ...paneInfo(existing), reused: true });
          }
          postPanesEvents.push({ blockId: body.blockId, status: 409, existing: existing.id, target });
          return send(409, {
            conflict: true,
            existingBlockId: existing.id,
            reuseKey,
            error: `reuse key "${reuseKey}" is already bound to a different target`,
          });
        }
      }

      if (!body.blockId || !body.sessionId) {
        return send(400, { error: "blockId and sessionId are required" });
      }
      const pane = {
        id: body.blockId,
        session: body.sessionId,
        title: body.title || "Phone",
        url: body.url,
        reuseKey,
        controlUrl: hasControl ? body.controlUrl : null,
        target,
      };
      panes.set(pane.id, pane);
      postPanesEvents.push({ blockId: pane.id, status: 200, reused: false, resolved: pane.id, target });
      return send(200, { ...paneInfo(pane), reused: false });
    }

    if (req.method === "POST" && req.url === "/panes/update") {
      const pane = panes.get(body.blockId);
      if (!pane) return send(400, { error: "pane not found" });
      if (body.urlOnly === true && pane.controlUrl) {
        return send(409, { conflict: true, blockId: pane.id, error: "pane is not a URL pane" });
      }
      const nextTarget = body.url && !pane.controlUrl ? `url-sha256:${sha256Hex(body.url)}` : null;
      if (body.expectedTarget) {
        const alreadyAtTarget = nextTarget !== null && pane.target === nextTarget;
        if (pane.target !== body.expectedTarget && !alreadyAtTarget) {
          updateEvents.push({ blockId: pane.id, status: 409, nextTarget });
          return send(409, { conflict: true, blockId: pane.id, error: "pane was retargeted concurrently" });
        }
      }
      if (body.url) pane.url = body.url;
      if (body.title) pane.title = body.title;
      if (nextTarget) pane.target = nextTarget;
      updateEvents.push({ blockId: pane.id, status: 200, nextTarget: pane.target });
      return send(200, paneInfo(pane));
    }

    if (req.method === "POST" && req.url === "/panes/focus") {
      const pane = panes.get(body.blockId);
      if (!pane) return send(400, { error: "pane not found" });
      return send(200, paneInfo(pane));
    }

    if (req.method === "POST" && req.url === "/panes/close") {
      const pane = panes.get(body.blockId);
      closeEvents.push({ blockId: body.blockId, found: Boolean(pane) });
      if (pane) {
        closedIds.add(pane.id);
        panes.delete(pane.id);
        const h = holders.get(pane.id);
        if (h && h.exitCode === null && h.signalCode === null) h.kill("SIGTERM");
        return send(200, { closed: pane.id });
      }
      if (body.blockId && closedIds.has(body.blockId)) {
        return send(200, { closed: body.blockId });
      }
      return send(400, { error: "pane not found" });
    }

    return send(404, { error: `unknown route ${req.url}` });
  });

  await new Promise((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  const appPort = appServer.address().port;

  const rexCtl = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "POST" && req.url === "/spawn") {
      const blockId = `block-${++blockSeq}`;
      const args = body.argv;
      const dashIdx = args.indexOf("--");
      const cmd = args.slice(dashIdx + 1);
      const envOverrides = {};
      let i = 0;
      if (cmd[0] === "env") {
        i = 1;
        while (i < cmd.length && cmd[i].includes("=")) {
          const eq = cmd[i].indexOf("=");
          envOverrides[cmd[i].slice(0, eq)] = cmd[i].slice(eq + 1);
          i++;
        }
      }
      const bin = cmd[i];
      const binArgs = cmd.slice(i + 1);
      const child = spawn(bin, binArgs, {
        env: {
          ...process.env,
          ...(options.extraEnv ?? {}),
          ...envOverrides,
          REX_BLOCK: blockId,
          REX_SESSION: "sess-reuse-test",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      holders.set(blockId, child);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ block_ids: [blockId] }));
      return;
    }

    if (req.method === "POST" && req.url === "/close") {
      rexCloseEvents.push({ blockId: body.blockId });
      const h = holders.get(body.blockId);
      if (h && h.exitCode === null && h.signalCode === null) h.kill("SIGTERM");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => rexCtl.listen(0, "127.0.0.1", resolve));
  const rexPort = rexCtl.address().port;

  const stubRex = path.join(work, "rex");
  fs.writeFileSync(
    stubRex,
    `#!/usr/bin/env node
const http = require("node:http");
const args = process.argv.slice(2);
function post(route, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request({
      hostname: "127.0.0.1",
      port: ${rexPort},
      path: route,
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    req.on("error", reject);
    req.end(data);
  });
}
(async () => {
  if (args[0] === "split" || args[0] === "run") {
    const out = await post("/spawn", { argv: args });
    process.stdout.write(out + "\\n");
    process.exit(0);
  }
  if (args[0] === "block" && args[1] === "close") {
    await post("/close", { blockId: args[args.length - 1] });
    process.exit(0);
  }
  process.exit(0);
})().catch((err) => {
  process.stderr.write(String(err) + "\\n");
  process.exit(1);
});
`,
    { mode: 0o755 },
  );

  t.after(async () => {
    for (const child of holders.values()) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await new Promise((resolve) => rexCtl.close(resolve));
    await new Promise((resolve) => appServer.close(resolve));
  });

  const baseEnv = {
    ...process.env,
    ...(options.extraEnv ?? {}),
    REXPHONE_HOME: homeDir,
    REXPHONE_PORT: String(appPort),
    REXPHONE_NO_PATH_AUGMENT: "1",
    REX_BIN_DIR: "",
    REX_BIN: stubRex,
    REX_BLOCK: "block-anchor",
    REX_SESSION: "sess-reuse-test",
  };

  const runCli = (args, envOverride = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn("bash", [cliBin, ...args], {
        env: { ...baseEnv, ...envOverride },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`rexphone ${args.join(" ")} timed out: ${stderr}`));
      }, 15_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ status: code, stdout, stderr });
      });
    });

  return {
    work,
    homeDir,
    authToken,
    panes,
    holders,
    seenBridgeTokens,
    seenControlUrls,
    postPanesEvents,
    updateEvents,
    closeEvents,
    rexCloseEvents,
    runCli,
    setGetPanesHook(fn) {
      getPanesHook = fn;
    },
    liveHolderIds: () => [...holders.entries()]
      .filter(([, c]) => c.exitCode === null && c.signalCode === null)
      .map(([id]) => id),
    async isBridgeStopped(blockId) {
      const ctrl = seenControlUrls.get(blockId);
      if (!ctrl) return true;
      try {
        await fetch(`${ctrl}/health`, { signal: AbortSignal.timeout(500) });
        return false;
      } catch {
        return true;
      }
    },
    armPreflightBarrier(count) {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      preflightGate = { remaining: count, promise, resolve };
    },
    setPostDelay(target, ms) {
      postDelayByTarget.set(target, ms);
    },
    clearPostDelays() {
      postDelayByTarget.clear();
    },
  };
}

test("same-URL concurrent opens converge to one winning block and one live holder", async (t) => {
  const h = await createHarness(t);
  h.armPreflightBarrier(2);

  const [r1, r2] = await Promise.all([
    h.runCli(["open", "--url", "https://app.lusor.ai/live/same", "--reuse=same-url", "--focus=false", "--json"]),
    h.runCli(["open", "--url", "https://app.lusor.ai/live/same", "--reuse=same-url", "--focus=false", "--json"]),
  ]);

  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r2.status, 0, r2.stderr);
  const p1 = JSON.parse(r1.stdout);
  const p2 = JSON.parse(r2.stdout);
  assert.equal(p1.blockId, p2.blockId);
  assert.equal(h.panes.size, 1);
  assert.equal(h.closeEvents.length, 0, "losing holder must not close winning pane");
  const converged = await waitUntil(() => h.liveHolderIds().length === 1);
  assert.equal(converged, true, `expected 1 live holder, got ${h.liveHolderIds().join(",")}`);
  assert.deepEqual(h.liveHolderIds(), [p1.blockId]);
});

test("different-URL concurrent opens sharing a key never return the wrong URL or overwrite the winner", async (t) => {
  const h = await createHarness(t);
  const urlA = "https://example.com/view-a";
  const urlB = "https://example.com/view-b";
  const targetA = `url-sha256:${sha256Hex(urlA)}`;
  const targetB = `url-sha256:${sha256Hex(urlB)}`;

  h.armPreflightBarrier(2);
  h.setPostDelay(targetB, 250);

  const [rA, rB] = await Promise.all([
    h.runCli(["open", "--url", urlA, "--reuse=shared-url", "--focus=false", "--json"]),
    h.runCli(["open", "--url", urlB, "--reuse=shared-url", "--focus=false", "--json"]),
  ]);

  assert.equal(rA.status, 0, rA.stderr);
  const pA = JSON.parse(rA.stdout);
  assert.equal(pA.target, targetA);

  assert.notEqual(rB.status, 0, "competing different URL must fail explicitly rather than returning view-a");
  assert.match(rB.stderr, /already bound to a different target/);
  assert.equal(h.panes.size, 1);
  assert.equal(h.panes.get(pA.blockId).url, urlA);
  assert.equal(h.panes.get(pA.blockId).target, targetA);

  const oneHolder = await waitUntil(() => h.liveHolderIds().length === 1);
  assert.equal(oneHolder, true, `expected 1 live holder, got ${h.liveHolderIds().join(",")}`);
  assert.deepEqual(h.liveHolderIds(), [pA.blockId]);
});

test("sequential URL retarget updates in place; concurrent same-URL retargets converge and different-URL retargets conflict", async (t) => {
  const h = await createHarness(t);
  const u1 = "https://example.com/step-1";
  const u2 = "https://example.com/step-2";
  const u3 = "https://example.com/step-3";
  const u4 = "https://example.com/step-4";
  const u5 = "https://example.com/step-5";

  const first = await h.runCli(["open", "--url", u1, "--reuse=agent", "--focus=false", "--json"]);
  assert.equal(first.status, 0, first.stderr);
  const blockId = JSON.parse(first.stdout).blockId;

  const seq = await h.runCli(["open", "--url", u2, "--reuse=agent", "--focus=false", "--json"]);
  assert.equal(seq.status, 0, seq.stderr);
  const seqPane = JSON.parse(seq.stdout);
  assert.equal(seqPane.blockId, blockId);
  assert.equal(seqPane.target, `url-sha256:${sha256Hex(u2)}`);
  assert.equal(h.holders.size, 1, "sequential URL retarget must not spawn a second holder");

  h.armPreflightBarrier(2);
  const [same1, same2] = await Promise.all([
    h.runCli(["open", "--url", u3, "--reuse=agent", "--focus=false", "--json"]),
    h.runCli(["open", "--url", u3, "--reuse=agent", "--focus=false", "--json"]),
  ]);
  assert.equal(same1.status, 0, same1.stderr);
  assert.equal(same2.status, 0, same2.stderr);
  assert.equal(JSON.parse(same1.stdout).blockId, blockId);
  assert.equal(JSON.parse(same2.stdout).blockId, blockId);
  assert.equal(h.panes.get(blockId).target, `url-sha256:${sha256Hex(u3)}`);

  h.armPreflightBarrier(2);
  const [diff1, diff2] = await Promise.all([
    h.runCli(["open", "--url", u4, "--reuse=agent", "--focus=false", "--json"]),
    h.runCli(["open", "--url", u5, "--reuse=agent", "--focus=false", "--json"]),
  ]);
  const statuses = [diff1.status, diff2.status].sort((a, b) => a - b);
  assert.equal(statuses[0], 0);
  assert.notEqual(statuses[1], 0);
  const winner = diff1.status === 0 ? diff1 : diff2;
  const loser = diff1.status === 0 ? diff2 : diff1;
  assert.equal(JSON.parse(winner.stdout).blockId, blockId);
  assert.equal(JSON.parse(winner.stdout).target, h.panes.get(blockId).target);
  assert.match(loser.stderr, /retargeted concurrently/);
  assert.equal(h.holders.size, 1);
});

test("same-device concurrent opens converge across canonical and alias selectors and reuse in preflight", async (t) => {
  const adbWork = mkTmpDir(t, "rexphone-adb-same-");
  const fakeAdbBin = makeFakeAdb(adbWork, ["emulator-5554", "emulator-5556"]);
  const h = await createHarness(t, {
    extraEnv: { PATH: `${fakeAdbBin}${path.delimiter}${process.env.PATH ?? ""}` },
  });

  h.armPreflightBarrier(2);
  const [r1, r2] = await Promise.all([
    h.runCli(["open", "--device", "adb:emulator-5554", "--local-only", "--reuse=pi", "--focus=false", "--json"]),
    h.runCli(["open", "--device", "emulator-5554", "--local-only", "--reuse=pi", "--focus=false", "--json"]),
  ]);

  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r2.status, 0, r2.stderr);
  const p1 = JSON.parse(r1.stdout);
  const p2 = JSON.parse(r2.stdout);
  assert.equal(p1.blockId, p2.blockId);
  assert.equal(p1.target, "device:adb:emulator-5554");
  assert.equal(h.panes.size, 1);

  const oneHolder = await waitUntil(() => h.liveHolderIds().length === 1);
  assert.equal(oneHolder, true, `expected 1 live holder, got ${h.liveHolderIds().join(",")}`);
  assert.deepEqual(h.liveHolderIds(), [p1.blockId]);
  for (const id of h.holders.keys()) {
    if (id !== p1.blockId) {
      assert.equal(await h.isBridgeStopped(id), true, `losing holder ${id} bridge must stop`);
    }
  }

  const holdersBefore = h.holders.size;
  const seq = await h.runCli(["open", "--device", "adb:emulator-5554", "--local-only", "--reuse=pi", "--focus=false", "--json"]);
  assert.equal(seq.status, 0, seq.stderr);
  assert.equal(JSON.parse(seq.stdout).blockId, p1.blockId);
  assert.equal(h.holders.size, holdersBefore);
});

test("different-device concurrent opens sharing a key yield one requested device and explicit failure for the other", async (t) => {
  const adbWork = mkTmpDir(t, "rexphone-adb-diff-");
  const fakeAdbBin = makeFakeAdb(adbWork, ["emulator-5554", "emulator-5556"]);
  const h = await createHarness(t, {
    extraEnv: { PATH: `${fakeAdbBin}${path.delimiter}${process.env.PATH ?? ""}` },
  });

  h.armPreflightBarrier(2);
  h.setPostDelay("device:adb:emulator-5556", 250);

  const [r1, r2] = await Promise.all([
    h.runCli(["open", "--device", "adb:emulator-5554", "--local-only", "--reuse=pi", "--focus=false", "--json"]),
    h.runCli(["open", "--device", "adb:emulator-5556", "--local-only", "--reuse=pi", "--focus=false", "--json"]),
  ]);

  assert.equal(r1.status, 0, r1.stderr);
  const p1 = JSON.parse(r1.stdout);
  assert.equal(p1.target, "device:adb:emulator-5554");

  assert.notEqual(r2.status, 0, "competing different device must fail explicitly");
  assert.match(r2.stderr, /already bound to a different target/);
  assert.equal(h.panes.size, 1);
  assert.equal(h.panes.get(p1.blockId).target, "device:adb:emulator-5554");

  const oneHolder = await waitUntil(() => h.liveHolderIds().length === 1);
  assert.equal(oneHolder, true, `expected 1 live holder, got ${h.liveHolderIds().join(",")}`);
  assert.deepEqual(h.liveHolderIds(), [p1.blockId]);
  for (const id of h.holders.keys()) {
    if (id !== p1.blockId) {
      assert.equal(await h.isBridgeStopped(id), true, `losing holder ${id} bridge must stop`);
    }
  }
});

test("local-only device vs URL sharing a key fails explicitly on concurrent race in both orders and switches cleanly sequentially", async (t) => {
  const adbWork = mkTmpDir(t, "rexphone-local-vs-url-");
  const fakeAdbBin = makeFakeAdb(adbWork, ["emulator-5554"]);
  const h = await createHarness(t, {
    extraEnv: { PATH: `${fakeAdbBin}${path.delimiter}${process.env.PATH ?? ""}` },
  });

  const liveUrl = "https://app.lusor.ai/live/run-1";
  const taggedLiveUrl = `${liveUrl}?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones`;
  const urlTarget = `url-sha256:${sha256Hex(taggedLiveUrl)}`;

  h.armPreflightBarrier(2);
  h.setPostDelay("device:adb:emulator-5554", 250);
  const [urlWin, devLose] = await Promise.all([
    h.runCli(["open", "--url", liveUrl, "--reuse=pi", "--focus=false", "--json"]),
    h.runCli(["open", "--device", "adb:emulator-5554", "--local-only", "--reuse=pi", "--focus=false", "--json"]),
  ]);
  assert.equal(urlWin.status, 0, urlWin.stderr);
  const urlPane = JSON.parse(urlWin.stdout);
  assert.equal(urlPane.target, urlTarget);
  assert.notEqual(devLose.status, 0, "local-only device must never accept a URL pane");
  assert.match(devLose.stderr, /already bound to a different target/);
  assert.equal(await waitUntil(() => h.liveHolderIds().length === 1), true);
  assert.deepEqual(h.liveHolderIds(), [urlPane.blockId]);

  h.clearPostDelays();
  const seqDev = await h.runCli(["open", "--device", "adb:emulator-5554", "--local-only", "--reuse=pi", "--focus=false", "--json"]);
  assert.equal(seqDev.status, 0, seqDev.stderr);
  const devPane = JSON.parse(seqDev.stdout);
  assert.notEqual(devPane.blockId, urlPane.blockId);
  assert.equal(devPane.target, "device:adb:emulator-5554");
  assert.equal(await waitUntil(() => h.liveHolderIds().length === 1), true);
  assert.deepEqual(h.liveHolderIds(), [devPane.blockId]);

  const seqUrl = await h.runCli(["open", "--url", liveUrl, "--reuse=pi", "--focus=false", "--json"]);
  assert.equal(seqUrl.status, 0, seqUrl.stderr);
  const urlPane2 = JSON.parse(seqUrl.stdout);
  assert.notEqual(urlPane2.blockId, devPane.blockId);
  assert.equal(urlPane2.target, urlTarget);
  assert.equal(await waitUntil(() => h.liveHolderIds().length === 1), true);
  assert.deepEqual(h.liveHolderIds(), [urlPane2.blockId]);
  assert.equal(await h.isBridgeStopped(devPane.blockId), true, "replaced device bridge must stop");

  h.armPreflightBarrier(2);
  h.setPostDelay(urlTarget, 350);
  const [devWin, urlLose] = await Promise.all([
    h.runCli(["open", "--device", "adb:emulator-5554", "--local-only", "--reuse=slot-dev-first", "--focus=false", "--json"]),
    h.runCli(["open", "--url", liveUrl, "--reuse=slot-dev-first", "--focus=false", "--json"]),
  ]);
  assert.equal(devWin.status, 0, devWin.stderr);
  const devWinPane = JSON.parse(devWin.stdout);
  assert.equal(devWinPane.target, "device:adb:emulator-5554");
  assert.notEqual(urlLose.status, 0, "competing URL open must not hijack an existing device pane");
  assert.match(urlLose.stderr, /already bound to a different target/);
  assert.equal(Boolean(h.panes.get(devWinPane.blockId).controlUrl), true);
  assert.equal(h.panes.get(devWinPane.blockId).target, "device:adb:emulator-5554");
  assert.equal(await waitUntil(() => h.liveHolderIds().length === 2), true);
  assert.ok(h.liveHolderIds().includes(devWinPane.blockId));
});

test("local-only caller never receives an existing or competing cloud pane and rejects cloud selectors without querying cloud", async (t) => {
  const adbWork = mkTmpDir(t, "rexphone-local-vs-cloud-");
  const fakeAdbBin = makeFakeAdb(adbWork, ["emulator-5554"]);
  const cloudApi = await createMockCloudApi(t, [
    { id: "dev-cloud-1", name: "Cloud Pixel", platform: "android", tier: "cloud_managed", connected: true },
  ]);
  const h = await createHarness(t, {
    extraEnv: {
      PATH: `${fakeAdbBin}${path.delimiter}${process.env.PATH ?? ""}`,
      LUSOR_API_URL: cloudApi.origin,
      LUSOR_API_KEY: "test-cloud-key",
    },
  });

  const cloudOpen = await h.runCli(["open", "--device", "cloud:dev-cloud-1", "--reuse=dev-cloud-1", "--focus=false", "--json"]);
  assert.equal(cloudOpen.status, 0, cloudOpen.stderr);
  const cloudPane = JSON.parse(cloudOpen.stdout);
  assert.equal(cloudPane.target, "device:cloud:dev-cloud-1");

  cloudApi.resetDeviceListCalls();
  const explicitLocal = await h.runCli(["open", "--device", "cloud:dev-cloud-1", "--local-only", "--reuse=dev-cloud-1", "--focus=false"]);
  assert.notEqual(explicitLocal.status, 0);
  assert.match(explicitLocal.stderr, /cannot open cloud device.*--local-only/);
  assert.equal(cloudApi.getDeviceListCalls(), 0);
  assert.ok(h.panes.has(cloudPane.blockId));

  const bareLocal = await h.runCli(["open", "--device", "dev-cloud-1", "--local-only", "--reuse=dev-cloud-1", "--focus=false"]);
  assert.notEqual(bareLocal.status, 0);
  assert.match(bareLocal.stderr, /no local phone matched/);
  assert.equal(cloudApi.getDeviceListCalls(), 0);
  assert.ok(h.panes.has(cloudPane.blockId));

  h.armPreflightBarrier(2);
  h.setPostDelay("device:adb:emulator-5554", 300);
  const [cloudRace, localRace] = await Promise.all([
    h.runCli(["open", "--device", "cloud:dev-cloud-1", "--reuse=shared-cloud", "--focus=false", "--json"]),
    h.runCli(["open", "--device", "adb:emulator-5554", "--local-only", "--reuse=shared-cloud", "--focus=false", "--json"]),
  ]);
  assert.equal(cloudRace.status, 0, cloudRace.stderr);
  assert.equal(JSON.parse(cloudRace.stdout).target, "device:cloud:dev-cloud-1");
  assert.notEqual(localRace.status, 0, "local-only race must never return cloud pane");
  assert.match(localRace.stderr, /already bound to a different target/);
  assert.equal(await waitUntil(() => h.liveHolderIds().length === 2), true);
});

test("credentials are never exposed in target metadata, CLI JSON, or errors, and token-distinct URLs do not collide", async (t) => {
  const adbWork = mkTmpDir(t, "rexphone-creds-");
  const fakeAdbBin = makeFakeAdb(adbWork, ["emulator-5554"]);
  const h = await createHarness(t, {
    extraEnv: { PATH: `${fakeAdbBin}${path.delimiter}${process.env.PATH ?? ""}` },
  });

  const secretA = "tok-secret-alpha-999";
  const secretB = "tok-secret-beta-888";
  const urlA = `https://example.com/live?token=${secretA}&x=1`;
  const urlB = `https://example.com/live?token=${secretB}&x=1`;

  h.armPreflightBarrier(2);
  h.setPostDelay(`url-sha256:${sha256Hex(urlB)}`, 250);
  const [resA, resB] = await Promise.all([
    h.runCli(["open", "--url", urlA, "--reuse=cred-slot", "--focus=false", "--json"]),
    h.runCli(["open", "--url", urlB, "--reuse=cred-slot", "--focus=false", "--json"]),
  ]);

  assert.equal(resA.status, 0, resA.stderr);
  assert.notEqual(resB.status, 0, "URLs differing only by token must not collide as the same target");
  const parsedA = JSON.parse(resA.stdout);
  assert.match(parsedA.target, /^url-sha256:[0-9a-f]{64}$/);
  for (const text of [resA.stdout, resA.stderr, resB.stdout, resB.stderr]) {
    assert.equal(text.includes(secretA), false, "secretA must not appear in output");
    assert.equal(text.includes(secretB), false, "secretB must not appear in output");
    assert.equal(text.includes(h.authToken), false, "app auth token must not appear in output");
  }

  h.clearPostDelays();
  const devRes = await h.runCli(["open", "--device", "adb:emulator-5554", "--local-only", "--reuse=dev-cred", "--focus=false", "--json"]);
  assert.equal(devRes.status, 0, devRes.stderr);
  assert.ok(h.seenBridgeTokens.size >= 1);
  for (const tok of h.seenBridgeTokens) {
    assert.equal(devRes.stdout.includes(tok), false, "bridge control token must not appear in CLI JSON");
    assert.equal(devRes.stderr.includes(tok), false, "bridge control token must not appear in stderr");
  }
});

test("installed realpath layout does not trigger phones.mjs CLI side effects or cloud calls", async (t) => {
  const installed = makeInstalledLayout(t);
  const wda = await createMockWdaRunner(t, {
    value: { ready: true, udid: "IPHONE-UDID-REALPATH", os: { version: "18.5" }, ios: {} },
  });
  const cloudApi = await createMockCloudApi(t, [
    { id: "dev-cloud-9", name: "Cloud Phone", platform: "android", tier: "cloud_managed", connected: true },
  ]);
  const emptyBin = mkTmpDir(t, "rexphone-no-adb-");
  const h = await createHarness(t, {
    cliBin: installed.cliBin,
    extraEnv: {
      PATH: `${emptyBin}${path.delimiter}${process.env.PATH ?? ""}`,
      LUSOR_WDA_URL: wda.url,
      LUSOR_API_URL: cloudApi.origin,
      LUSOR_API_KEY: "test-cloud-key",
    },
  });

  const udidRes = await h.runCli([
    "open", "--device", "IPHONE-UDID-REALPATH", "--local-only", "--reuse=inst-udid", "--focus=false", "--json",
  ]);
  assert.equal(udidRes.status, 0, udidRes.stderr);
  const udidPane = JSON.parse(udidRes.stdout);
  assert.equal(udidPane.target, wdaUdidTarget("IPHONE-UDID-REALPATH", wda.url));
  assert.equal(cloudApi.getDeviceListCalls(), 0, "--local-only UDID open must never query cloud");

  const urlRes = await h.runCli([
    "open", "--wda-url", `${wda.url}/`, "--local-only", "--reuse=inst-url", "--focus=false", "--json",
  ]);
  assert.equal(urlRes.status, 0, urlRes.stderr);
  const urlPane = JSON.parse(urlRes.stdout);
  assert.equal(urlPane.target, `device:wda:${wda.url}`);
  assert.equal(cloudApi.getDeviceListCalls(), 0, "--local-only --wda-url open must never query cloud");
});

test("explicit iPhone UDID stays pinned across registration, reuse, forward swap, and bridge restart", async (t) => {
  const wda = await createMockWdaRunner(t, {
    value: { ready: true, udid: "IPHONE-UDID-A", os: { version: "18.5" }, ios: {} },
  });
  const h = await createHarness(t, {
    extraEnv: { LUSOR_WDA_URL: wda.url },
  });

  const openA = await h.runCli([
    "open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-pin", "--focus=false", "--json",
  ]);
  assert.equal(openA.status, 0, openA.stderr);
  const paneA = JSON.parse(openA.stdout);
  assert.equal(paneA.target, wdaUdidTarget("IPHONE-UDID-A", wda.url));
  assert.equal(h.panes.size, 1);

  const reuseA = await h.runCli([
    "open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-pin", "--focus=false", "--json",
  ]);
  assert.equal(reuseA.status, 0, reuseA.stderr);
  assert.equal(JSON.parse(reuseA.stdout).blockId, paneA.blockId);
  assert.equal(h.holders.size, 1, "same UDID reuse must not spawn a second holder");

  const firstCtrl = h.seenControlUrls.get(paneA.blockId);
  assert.ok(firstCtrl, "expected bridge control URL for pinned UDID pane");
  const holderA = h.holders.get(paneA.blockId);
  const bridgePid1 = findBridgePid(holderA.pid);
  assert.ok(bridgePid1, "expected running bridge child process");
  process.kill(bridgePid1, "SIGKILL");

  const restarted = await waitUntil(() => {
    const cur = h.seenControlUrls.get(paneA.blockId);
    return Boolean(cur && cur !== firstCtrl);
  }, 8_000);
  assert.equal(restarted, true, "bridge should restart when the same UDID remains on the forward");
  assert.equal(h.panes.get(paneA.blockId)?.target, wdaUdidTarget("IPHONE-UDID-A", wda.url));

  wda.setStatus({
    value: { ready: true, udid: "IPHONE-UDID-B", os: { version: "18.5" }, ios: {} },
  });

  const staleReuse = await h.runCli([
    "open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-pin", "--focus=false", "--json",
  ]);
  assert.notEqual(staleReuse.status, 0, "reuse must fail closed when forward switched to a different UDID");

  const staleCanonical = await h.runCli([
    "open", "--device", "wda-udid:IPHONE-UDID-A", "--local-only", "--reuse=ios-pin", "--focus=false", "--json",
  ]);
  assert.notEqual(staleCanonical.status, 0, "canonical wda-udid reuse must fail closed on UDID mismatch");
  assert.match(staleCanonical.stderr, /UDID mismatch/);

  const ctrlBeforeMismatch = h.seenControlUrls.get(paneA.blockId);
  const postCountBefore = h.postPanesEvents.length;
  const bridgePid2 = findBridgePid(holderA.pid);
  assert.ok(bridgePid2, "expected restarted bridge child process");
  process.kill(bridgePid2, "SIGKILL");

  const failedClosed = await waitUntil(
    () => !h.panes.has(paneA.blockId) && !h.liveHolderIds().includes(paneA.blockId),
    8_000,
  );
  assert.equal(failedClosed, true, "holder must fail closed and close pane when forward swaps to a different UDID");
  assert.equal(h.seenControlUrls.get(paneA.blockId), ctrlBeforeMismatch, "must not attach a new bridge to the wrong UDID");
  assert.equal(h.postPanesEvents.length, postCountBefore, "must not re-register pane for the wrong UDID");

  wda.setStatus({
    value: { ready: true, udid: "IPHONE-UDID-A", os: { version: "18.5" }, ios: {} },
  });
  const openA2 = await h.runCli([
    "open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-missing", "--focus=false", "--json",
  ]);
  assert.equal(openA2.status, 0, openA2.stderr);
  const paneA2 = JSON.parse(openA2.stdout);

  wda.setStatus({
    value: { ready: true, os: { version: "18.5" }, ios: { runnerInstanceId: "proc-missing-udid" } },
  });
  const holderA2 = h.holders.get(paneA2.blockId);
  const bridgePid3 = findBridgePid(holderA2.pid);
  assert.ok(bridgePid3, "expected bridge child process before missing-UDID restart");
  process.kill(bridgePid3, "SIGKILL");

  const failedClosedMissing = await waitUntil(
    () => !h.panes.has(paneA2.blockId) && !h.liveHolderIds().includes(paneA2.blockId),
    8_000,
  );
  assert.equal(failedClosedMissing, true, "holder must fail closed when runner omits UDID on bridge restart");

  const initMissing = await h.runCli([
    "open", "--device", "wda-udid:IPHONE-UDID-A", "--local-only", "--reuse=ios-missing", "--focus=false", "--json",
  ]);
  assert.notEqual(initMissing.status, 0, "initial open for explicit UDID must fail closed when runner omits UDID");
  assert.match(initMissing.stderr, /UDID mismatch/);
  assert.equal(h.panes.size, 0);
});

test("ordinary endpoint-only WDA opens work without udid, ignore runnerInstanceId, and keep URL semantics", async (t) => {
  const wda = await createMockWdaRunner(t, {
    value: {
      ready: true,
      os: { name: "iOS", version: "18.5" },
      ios: { ip: "192.168.1.20", runnerInstanceId: "runner-inst-1" },
      device: "iphone",
    },
  });
  const h = await createHarness(t, {
    extraEnv: { LUSOR_WDA_URL: wda.url },
  });

  const byInstance = await h.runCli([
    "open", "--device", "runner-inst-1", "--local-only", "--reuse=no-conflate", "--focus=false", "--json",
  ]);
  assert.notEqual(byInstance.status, 0, "runnerInstanceId must never be treated as a device UDID");

  const openUrl = await h.runCli([
    "open", "--wda-url", wda.url, "--local-only", "--reuse=lusor-endpoint", "--focus=false", "--json",
  ]);
  assert.equal(openUrl.status, 0, openUrl.stderr);
  const pane = JSON.parse(openUrl.stdout);
  assert.equal(pane.target, `device:wda:${wda.url}`);

  const reuseKey = await h.runCli([
    "open", "--device", `wda:${wda.url}`, "--local-only", "--reuse=lusor-endpoint", "--focus=false", "--json",
  ]);
  assert.equal(reuseKey.status, 0, reuseKey.stderr);
  assert.equal(JSON.parse(reuseKey.stdout).blockId, pane.blockId);

  const ctrlBefore = h.seenControlUrls.get(pane.blockId);
  wda.setStatus({
    value: {
      ready: true,
      os: { name: "iOS", version: "18.5" },
      ios: { ip: "192.168.1.20", runnerInstanceId: "runner-inst-2" },
      device: "iphone",
    },
  });
  const holder = h.holders.get(pane.blockId);
  const bridgePid = findBridgePid(holder.pid);
  assert.ok(bridgePid);
  process.kill(bridgePid, "SIGKILL");

  const restarted = await waitUntil(() => {
    const cur = h.seenControlUrls.get(pane.blockId);
    return Boolean(cur && cur !== ctrlBefore);
  }, 8_000);
  assert.equal(restarted, true, "endpoint-only WDA pane must restart cleanly across runnerInstanceId changes");
  assert.equal(h.panes.get(pane.blockId)?.target, `device:wda:${wda.url}`);

  wda.setStatus({
    value: { ready: true, udid: "IPHONE-UDID-EXPLICIT", os: { version: "18.5" }, ios: {} },
  });
  const explicitEndpointWithUdid = await h.runCli([
    "open", "--wda-url", wda.url, "--local-only", "--reuse=explicit-url-only", "--focus=false", "--json",
  ]);
  assert.equal(explicitEndpointWithUdid.status, 0, explicitEndpointWithUdid.stderr);
  assert.equal(JSON.parse(explicitEndpointWithUdid.stdout).target, `device:wda:${wda.url}`);

  h.armPreflightBarrier(2);
  h.setPostDelay(`device:wda:${wda.url}`, 250);
  const [udidRace, urlRace] = await Promise.all([
    h.runCli(["open", "--device", "IPHONE-UDID-EXPLICIT", "--local-only", "--reuse=udid-vs-url", "--focus=false", "--json"]),
    h.runCli(["open", "--wda-url", wda.url, "--local-only", "--reuse=udid-vs-url", "--focus=false", "--json"]),
  ]);
  assert.equal(udidRace.status, 0, udidRace.stderr);
  assert.equal(JSON.parse(udidRace.stdout).target, wdaUdidTarget("IPHONE-UDID-EXPLICIT", wda.url));
  assert.notEqual(urlRace.status, 0, "explicit endpoint-only open must not silently reuse a UDID-pinned pane");
  assert.match(urlRace.stderr, /already bound to a different target/);
});

test("reopening a UDID that moved to a new endpoint does not reuse a live bridge on the old endpoint", async (t) => {
  const wda1 = await createMockWdaRunner(t, {
    value: { ready: true, udid: "IPHONE-UDID-A", os: { version: "18.5" }, ios: {} },
  });
  const wda2 = await createMockWdaRunner(t, {
    value: { ready: true, udid: "IPHONE-UDID-B", os: { version: "18.5" }, ios: {} },
  });
  const h = await createHarness(t);

  const open1 = await h.runCli(
    ["open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-move", "--focus=false", "--json"],
    { LUSOR_WDA_URL: wda1.url },
  );
  assert.equal(open1.status, 0, open1.stderr);
  const pane1 = JSON.parse(open1.stdout);
  assert.equal(pane1.target, wdaUdidTarget("IPHONE-UDID-A", wda1.url));
  assert.ok(!pane1.target.includes("IPHONE-UDID-A") && !pane1.target.includes(wda1.url));

  const reuseSame = await h.runCli(
    ["open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-move", "--focus=false", "--json"],
    { LUSOR_WDA_URL: `${wda1.url}/` },
  );
  assert.equal(reuseSame.status, 0, reuseSame.stderr);
  assert.equal(JSON.parse(reuseSame.stdout).blockId, pane1.blockId);
  assert.equal(h.holders.size, 1);

  wda1.setStatus({ value: { ready: true, udid: "IPHONE-UDID-B", os: { version: "18.5" }, ios: {} } });
  wda2.setStatus({ value: { ready: true, udid: "IPHONE-UDID-A", os: { version: "18.5" }, ios: {} } });

  const open2 = await h.runCli(
    ["open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-move", "--focus=false", "--json"],
    { LUSOR_WDA_URL: wda2.url },
  );
  assert.equal(open2.status, 0, open2.stderr);
  const pane2 = JSON.parse(open2.stdout);
  assert.notEqual(pane2.blockId, pane1.blockId, "must not reuse stale live bridge bound to the old endpoint");
  assert.equal(pane2.target, wdaUdidTarget("IPHONE-UDID-A", wda2.url));
  assert.equal(h.panes.size, 1);
  assert.ok(!h.panes.has(pane1.blockId));
  assert.equal(await waitUntil(() => !h.liveHolderIds().includes(pane1.blockId)), true);
  assert.deepEqual(h.liveHolderIds(), [pane2.blockId]);

  wda1.setStatus({ value: { ready: true, udid: "IPHONE-UDID-A", os: { version: "18.5" }, ios: {} } });
  h.armPreflightBarrier(2);
  h.setPostDelay(wdaUdidTarget("IPHONE-UDID-A", wda2.url), 250);
  const [race1, race2] = await Promise.all([
    h.runCli(
      ["open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-two-ep-race", "--focus=false", "--json"],
      { LUSOR_WDA_URL: wda1.url },
    ),
    h.runCli(
      ["open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-two-ep-race", "--focus=false", "--json"],
      { LUSOR_WDA_URL: wda2.url },
    ),
  ]);
  assert.equal(race1.status, 0, race1.stderr);
  assert.equal(JSON.parse(race1.stdout).target, wdaUdidTarget("IPHONE-UDID-A", wda1.url));
  assert.notEqual(race2.status, 0, "concurrent open on a different endpoint must conflict instead of reusing");
  assert.match(race2.stderr, /already bound to a different target/);

  wda1.setStatus({ value: { ready: true, udid: "IPHONE-UDID-B", os: { version: "18.5" }, ios: {} } });
  let wda2PostDiscCalls = 0;
  wda2.setStatus(() => {
    wda2PostDiscCalls++;
    return wda2PostDiscCalls === 1
      ? { value: { ready: true, udid: "IPHONE-UDID-A", os: { version: "18.5" }, ios: {} } }
      : { value: { ready: true, udid: "IPHONE-UDID-B", os: { version: "18.5" }, ios: {} } };
  });
  const shiftedAfterDiscovery = await h.runCli(
    ["open", "--device", "IPHONE-UDID-A", "--local-only", "--reuse=ios-two-ep-race", "--focus=false", "--json"],
    { LUSOR_WDA_URL: wda2.url },
  );
  assert.notEqual(shiftedAfterDiscovery.status, 0, "must fail closed when endpoint swaps after CLI discovery");
  assert.match(shiftedAfterDiscovery.stderr, /UDID mismatch/);
  assert.ok(!h.panes.has(JSON.parse(race1.stdout).blockId), "stale pane from old endpoint must not remain reused");
});

test("opener does not close its registered winner if another opener retargets that winner before verification", async (t) => {
  const h = await createHarness(t);
  const urlA = "https://example.com/winner-a";
  const urlB = "https://example.com/winner-b";
  const targetA = `url-sha256:${sha256Hex(urlA)}`;
  const targetB = `url-sha256:${sha256Hex(urlB)}`;

  let retargeted = false;
  let openerBPromise = null;
  h.setGetPanesHook(async () => {
    if (!retargeted && h.panes.size === 1) {
      const onlyPane = [...h.panes.values()][0];
      if (onlyPane.target === targetA) {
        retargeted = true;
        openerBPromise = h.runCli(["open", "--url", urlB, "--reuse=retarget-race", "--focus=false", "--json"]);
        const resB = await openerBPromise;
        assert.equal(resB.status, 0, resB.stderr);
      }
    }
  });

  const resA = await h.runCli(["open", "--url", urlA, "--reuse=retarget-race", "--focus=false", "--json"]);
  assert.ok(openerBPromise, "expected Opener B to retarget the registered winner before Opener A verified");
  const resB = await openerBPromise;
  const paneB = JSON.parse(resB.stdout);

  assert.notEqual(resA.status, 0, "Opener A must not report success after its pane was retargeted to urlB");
  assert.match(resA.stderr, /retargeted after registration/);
  assert.equal(h.closeEvents.length, 0, "Opener A must never call /panes/close on the retargeted winner");
  assert.equal(
    h.rexCloseEvents.filter((e) => e.blockId === paneB.blockId).length,
    0,
    "Opener A must never close the Rex block of the retargeted winner",
  );
  assert.equal(h.panes.size, 1);
  assert.equal(h.panes.get(paneB.blockId)?.url, urlB);
  assert.equal(h.panes.get(paneB.blockId)?.target, targetB);
  assert.deepEqual(h.liveHolderIds(), [paneB.blockId]);
});

test("Sources/RexPhone.swift enforces exact target matching and 409 conflict on mismatched reuseKey", () => {
  const swift = fs.readFileSync(path.join(REX_ROOT, "Sources/RexPhone.swift"), "utf8");
  assert.match(swift, /import CryptoKit/);
  assert.match(swift, /var target: String/);
  assert.match(swift, /"target": target/);
  assert.match(swift, /isLocalDeviceTarget/);
  assert.match(swift, /device:wda-udid-sha256:/);
  assert.match(swift, /existing\.target == target/);
  assert.match(swift, /return reply\(409,/);
  assert.match(swift, /expectedTarget/);
  assert.match(swift, /url-sha256:/);
});
