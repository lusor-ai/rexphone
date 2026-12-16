import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REX_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function mkTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeNoopPkillEnv(work, extra = {}) {
  const stubBin = path.join(work, "stub-bin");
  fs.mkdirSync(stubBin, { recursive: true });
  fs.writeFileSync(path.join(stubBin, "pkill"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return {
    ...process.env,
    ...extra,
    PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ""}`,
  };
}

function runShellFunction(scriptPath, fnName, setupBash, args = []) {
  const quotedArgs = args.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
  const script = fs.readFileSync(scriptPath, "utf8");
  const fnRe = new RegExp(`^${fnName}\\(\\) \\{[\\s\\S]*?^\\}`, "m");
  const match = script.match(fnRe);
  assert.ok(match, `missing ${fnName}() in ${path.basename(scriptPath)}`);
  const body = `set -euo pipefail\n${setupBash}\n${match[0]}\n${fnName} ${quotedArgs}\n`;
  return execFileSync("bash", ["-c", body], { encoding: "utf8" });
}

test("bash -n passes on all Rex shell scripts", () => {
  for (const rel of ["bin/rexphone", "bin/rexphone-pane", "install.sh", "uninstall.sh"]) {
    const full = path.join(REX_ROOT, rel);
    const res = spawnSync("bash", ["-n", full], { encoding: "utf8" });
    assert.equal(res.status, 0, `${rel}: ${res.stderr}`);
  }
});

test("rexphone-pane rejects missing values on value-taking flags cleanly", () => {
  const pane = path.join(REX_ROOT, "bin/rexphone-pane");
  for (const flag of ["--device", "--wda-url", "--url", "--title", "--reuse", "--focus"]) {
    const res = spawnSync("bash", [pane, flag], {
      encoding: "utf8",
      timeout: 3_000,
      env: { ...process.env, REX_BLOCK: "b-test", REX_SESSION: "s-test" },
    });
    assert.notEqual(res.status, 0, `${flag} should fail`);
    assert.match(res.stderr, new RegExp(`missing value for ${flag}`));
  }
});

test("tag_url in bin/rexphone and bin/rexphone-pane tags app.lusor.ai URLs with all 3 UTM params", () => {
  const bdir = path.join(REX_ROOT, "bridge");
  const expected =
    "https://app.lusor.ai/live/abc?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones";
  const expectedWithQuery =
    "https://app.lusor.ai/live/abc?x=1&utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones";

  for (const rel of ["bin/rexphone", "bin/rexphone-pane"]) {
    const scriptPath = path.join(REX_ROOT, rel);
    const setup = `bridge_dir() { printf '%s' '${bdir.replaceAll("'", "'\\''")}'; }`;
    assert.equal(runShellFunction(scriptPath, "tag_url", setup, ["https://app.lusor.ai/live/abc"]), expected);
    assert.equal(
      runShellFunction(scriptPath, "tag_url", setup, ["https://app.lusor.ai/live/abc?x=1"]),
      expectedWithQuery,
    );
    assert.equal(
      runShellFunction(scriptPath, "tag_url", setup, ["https://example.com/live/abc"]),
      "https://example.com/live/abc",
    );
  }
});

test("Makefile install and uninstall handle spaces, quotes, and literal $ in APPDIR/PREFIX and reject empty", async (t) => {
  const work = mkTmpDir(t, "rexphone-make-");
  const srcDir = path.join(work, "src");
  fs.mkdirSync(path.join(srcDir, "Sources"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "lua"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "bridge"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "skills/rexphone"), { recursive: true });
  fs.copyFileSync(path.join(REX_ROOT, "Makefile"), path.join(srcDir, "Makefile"));

  for (const rel of [
    "Sources/RexPhone.swift",
    "Info.plist",
    "RexPhone.icns",
    "bin/rexphone",
    "bin/rexphone-pane",
    "lua/rexphone.lua",
    "bridge/phones.mjs",
    "bridge/stream.mjs",
    "bridge/device.mjs",
    "bridge/lusor.mjs",
    "bridge/server.mjs",
    "bridge/viewer.html",
    "skills/rexphone/SKILL.md",
    "README.md",
    "LICENSE",
  ]) {
    fs.writeFileSync(path.join(srcDir, rel), "stub\n");
  }

  const builtApp = path.join(srcDir, "build/RexPhone.app");
  fs.mkdirSync(path.join(builtApp, "Contents/Resources/skills/rexphone"), { recursive: true });
  fs.writeFileSync(path.join(builtApp, "Contents/Resources/rexphone"), "#!/bin/bash\n", { mode: 0o755 });
  fs.writeFileSync(path.join(builtApp, "Contents/Resources/skills/rexphone/SKILL.md"), "stub\n");
  const future = new Date(Date.now() + 10_000);
  fs.utimesSync(builtApp, future, future);

  const trickyAppDir = path.join(work, `a $b "q" 's'`);
  const trickyPrefix = path.join(work, `p $r "t" 'u'`);
  const siblingGuard = path.join(work, "a");
  fs.mkdirSync(siblingGuard, { recursive: true });
  fs.writeFileSync(path.join(siblingGuard, "keep.txt"), "untouched");

  const makeEnv = makeNoopPkillEnv(work);
  const pkillTrap = path.join(work, "stub-bin/pkill");
  fs.writeFileSync(pkillTrap, "#!/bin/sh\necho 'broad pkill must not run' >&2\nexit 99\n", { mode: 0o755 });

  const otherAppDir = path.join(work, "other-apps");
  const targetBin = path.join(trickyAppDir, "RexPhone.app/Contents/MacOS/RexPhone");
  const otherBin = path.join(otherAppDir, "RexPhone.app/Contents/MacOS/RexPhone");
  const psTablePath = path.join(work, "ps-table.txt");
  fs.writeFileSync(
    path.join(work, "stub-bin/ps"),
    `#!/bin/sh\ncat ${JSON.stringify(psTablePath)}\n`,
    { mode: 0o755 },
  );
  const spawnSleep = () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    t.after(() => { try { child.kill("SIGKILL"); } catch {} });
    return child;
  };
  const isAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const waitGone = (child) =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), 2_000);
          child.once("exit", () => { clearTimeout(timer); resolve(true); });
        });
  const matchingProc = spawnSleep();
  const siblingProc = spawnSleep();
  fs.writeFileSync(psTablePath, `  ${matchingProc.pid} ${targetBin}\n  ${siblingProc.pid} ${otherBin}\n`);

  const installCli = spawnSync(
    "make",
    ["-C", srcDir, `APPDIR=${trickyAppDir}`, `PREFIX=${trickyPrefix}`, "install"],
    { encoding: "utf8", env: makeEnv },
  );
  assert.equal(installCli.status, 0, installCli.stderr);
  assert.equal(await waitGone(matchingProc), true, "install must stop the matching APPDIR RexPhone process");
  assert.equal(isAlive(siblingProc.pid), true, "install at custom APPDIR must not stop another RexPhone process");
  assert.ok(fs.existsSync(path.join(trickyAppDir, "RexPhone.app/Contents/Resources/rexphone")));
  assert.ok(fs.existsSync(path.join(trickyAppDir, "RexPhone.app/Contents/Resources/skills/rexphone/SKILL.md")));
  assert.equal(
    fs.readlinkSync(path.join(trickyPrefix, "bin/rexphone")),
    path.join(trickyAppDir, "RexPhone.app/Contents/Resources/rexphone"),
  );
  assert.equal(fs.readFileSync(path.join(siblingGuard, "keep.txt"), "utf8"), "untouched");

  const matchingProc2 = spawnSleep();
  fs.writeFileSync(psTablePath, `  ${matchingProc2.pid} ${targetBin}\n  ${siblingProc.pid} ${otherBin}\n`);
  const uninstallCli = spawnSync(
    "make",
    ["-C", srcDir, `APPDIR=${trickyAppDir}`, `PREFIX=${trickyPrefix}`, "uninstall"],
    { encoding: "utf8", env: makeEnv },
  );
  assert.equal(uninstallCli.status, 0, uninstallCli.stderr);
  assert.equal(await waitGone(matchingProc2), true, "uninstall must stop the matching APPDIR RexPhone process");
  assert.equal(isAlive(siblingProc.pid), true, "uninstall at custom APPDIR must not stop another RexPhone process");
  fs.writeFileSync(psTablePath, "");
  assert.equal(fs.existsSync(path.join(trickyAppDir, "RexPhone.app")), false);
  assert.equal(fs.existsSync(path.join(trickyPrefix, "bin/rexphone")), false);
  assert.equal(fs.readFileSync(path.join(siblingGuard, "keep.txt"), "utf8"), "untouched");

  const installEnv = spawnSync("make", ["-C", srcDir, "install"], {
    encoding: "utf8",
    env: makeNoopPkillEnv(work, { APPDIR: trickyAppDir, PREFIX: trickyPrefix }),
  });
  assert.equal(installEnv.status, 0, installEnv.stderr);
  assert.ok(fs.existsSync(path.join(trickyAppDir, "RexPhone.app/Contents/Resources/rexphone")));

  const emptyAppDir = spawnSync("make", ["-C", srcDir, "APPDIR=", `PREFIX=${trickyPrefix}`, "install"], {
    encoding: "utf8",
    env: makeEnv,
  });
  assert.notEqual(emptyAppDir.status, 0);
  assert.match(emptyAppDir.stderr, /APPDIR must not be empty/);

  const emptyPrefix = spawnSync("make", ["-C", srcDir, `APPDIR=${trickyAppDir}`, "PREFIX=", "uninstall"], {
    encoding: "utf8",
    env: makeEnv,
  });
  assert.notEqual(emptyPrefix.status, 0);
  assert.match(emptyPrefix.stderr, /PREFIX must not be empty/);
});

test("install.sh escapes Lua APPDIR strings safely and preserves exact @APPDIR@ sentinel", (t) => {
  const work = mkTmpDir(t, "rexphone-lua-");
  const installScript = fs.readFileSync(path.join(REX_ROOT, "install.sh"), "utf8");
  const match = installScript.match(/mkdir -p "\$config_dir\/rexphone"\nnode -e '([\s\S]*?)' -- "\$here\/lua\/rexphone\.lua"/);
  assert.ok(match, "missing Lua substitution node snippet in install.sh");
  const snippet = match[1];
  const srcLua = path.join(REX_ROOT, "lua/rexphone.lua");

  const atDir = "@custom/apps";
  const dstAt = path.join(work, "at-init.lua");
  execFileSync("node", ["-e", snippet, "--", srcLua, dstAt, atDir]);
  const renderedAt = fs.readFileSync(dstAt, "utf8");
  assert.ok(renderedAt.includes('local APPDIR = "@custom/apps"'));
  assert.ok(renderedAt.includes('if APPDIR == "@APPDIR@" then'));

  const specialDir = `/tmp/dir "quoted" \\slash $&dollar\tname`;
  const dstSpecial = path.join(work, "special-init.lua");
  execFileSync("node", ["-e", snippet, "--", srcLua, dstSpecial, specialDir]);
  const renderedSpecial = fs.readFileSync(dstSpecial, "utf8");
  assert.ok(renderedSpecial.includes('local APPDIR = "/tmp/dir \\"quoted\\" \\\\slash $&dollar\\tname"'));
  assert.ok(renderedSpecial.includes('if APPDIR == "@APPDIR@" then'));
});

test("uninstall.sh leaves multiline require(\"rexphone\").setup{...} intact and removes default one-liner", (t) => {
  const work = mkTmpDir(t, "rexphone-uninstall-");
  const appDir = path.join(work, "apps");
  const prefix = path.join(work, "local");
  const homeDir = path.join(work, "home");
  const rexDir = path.join(work, "rex-config");
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(rexDir, { recursive: true });

  const configFile = path.join(rexDir, "init.lua");
  const multiline = [
    "local existing = true",
    'require("rexphone").setup{',
    '  key = "shift+cmd+p",',
    '  split = "left",',
    "}",
    "",
  ].join("\n");
  fs.writeFileSync(configFile, multiline);

  const env = makeNoopPkillEnv(work, {
    APPDIR: appDir,
    PREFIX: prefix,
    SKILLDIR: path.join(work, "skills"),
    REXPHONE_HOME: homeDir,
    REX_CONFIG: configFile,
    REX_BIN: "/nonexistent/rex",
  });

  const resMulti = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], { encoding: "utf8", env });
  assert.equal(resMulti.status, 0, resMulti.stderr);
  assert.equal(fs.readFileSync(configFile, "utf8"), multiline);
  assert.match(resMulti.stdout, /Left customized rexphone config/);

  const singleLine = [
    "local existing = true",
    'require("rexphone").setup{}',
    "",
  ].join("\n");
  fs.writeFileSync(configFile, singleLine);

  const resSingle = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], { encoding: "utf8", env });
  assert.equal(resSingle.status, 0, resSingle.stderr);
  assert.equal(fs.readFileSync(configFile, "utf8"), "local existing = true\n");
});

test("uninstall.sh succeeds when RexPhone.app is stopped and rexphone ls fails", (t) => {
  const work = mkTmpDir(t, "rexphone-uninstall-stopped-");
  const appDir = path.join(work, "apps");
  const prefix = path.join(work, "local");
  const homeDir = path.join(work, "home");
  const rexDir = path.join(work, "rex-config");
  const appRes = path.join(appDir, "RexPhone.app/Contents/Resources");
  fs.mkdirSync(appRes, { recursive: true });
  fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(rexDir, "rexphone"), { recursive: true });

  const appCli = path.join(appRes, "rexphone");
  fs.writeFileSync(appCli, "#!/bin/bash\necho 'RexPhone is not running' >&2\nexit 1\n", { mode: 0o755 });
  const stubCli = path.join(prefix, "bin/rexphone");
  fs.symlinkSync(appCli, stubCli);
  const stubRex = path.join(work, "rex-stub");
  fs.writeFileSync(stubRex, "#!/bin/bash\nexit 0\n", { mode: 0o755 });

  const configFile = path.join(rexDir, "init.lua");
  fs.writeFileSync(configFile, 'local keep = 1\nrequire("rexphone").setup{}\n');

  const env = makeNoopPkillEnv(work, {
    APPDIR: appDir,
    PREFIX: prefix,
    SKILLDIR: path.join(work, "skills"),
    REXPHONE_HOME: homeDir,
    REX_CONFIG: configFile,
    REX_BIN: stubRex,
  });

  const res = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], { encoding: "utf8", env });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(path.join(appDir, "RexPhone.app")), false);
  assert.equal(fs.existsSync(stubCli), false);
  assert.equal(fs.existsSync(path.join(rexDir, "rexphone")), false);
  assert.equal(fs.readFileSync(configFile, "utf8"), "local keep = 1\n");
});

test("install.sh, uninstall.sh, and Makefile resolve relative APPDIR/PREFIX paths to absolute paths", (t) => {
  const work = mkTmpDir(t, "rexphone-rel-");
  const realWork = fs.realpathSync(work);

  for (const rel of ["install.sh", "uninstall.sh"]) {
    const scriptPath = path.join(REX_ROOT, rel);
    const out = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail; cd "${work}"; ${fs.readFileSync(scriptPath, "utf8").match(/^resolve_abs\(\) \{[\s\S]*?^\}/m)[0]}; resolve_abs "$1"`,
        "--",
        '@rel $dir "q"',
      ],
      { encoding: "utf8" },
    );
    assert.equal(out, path.join(realWork, '@rel $dir "q"'));
  }

  const srcDir = path.join(work, "src");
  fs.mkdirSync(path.join(srcDir, "Sources"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "lua"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "bridge"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "skills/rexphone"), { recursive: true });
  fs.copyFileSync(path.join(REX_ROOT, "Makefile"), path.join(srcDir, "Makefile"));
  for (const rel of [
    "Sources/RexPhone.swift",
    "Info.plist",
    "RexPhone.icns",
    "bin/rexphone",
    "bin/rexphone-pane",
    "lua/rexphone.lua",
    "bridge/phones.mjs",
    "bridge/stream.mjs",
    "bridge/device.mjs",
    "bridge/lusor.mjs",
    "bridge/server.mjs",
    "bridge/viewer.html",
    "skills/rexphone/SKILL.md",
    "README.md",
    "LICENSE",
  ]) {
    fs.writeFileSync(path.join(srcDir, rel), "stub\n");
  }
  const builtApp = path.join(srcDir, "build/RexPhone.app");
  fs.mkdirSync(path.join(builtApp, "Contents/Resources/skills/rexphone"), { recursive: true });
  fs.writeFileSync(path.join(builtApp, "Contents/Resources/rexphone"), "#!/bin/bash\necho ok\n", { mode: 0o755 });
  fs.writeFileSync(path.join(builtApp, "Contents/Resources/skills/rexphone/SKILL.md"), "stub\n");
  const future = new Date(Date.now() + 10_000);
  fs.utimesSync(builtApp, future, future);

  const relApp = "./@rel $apps";
  const relPrefix = "./rel $prefix";
  const makeEnv = makeNoopPkillEnv(work);
  const installRes = spawnSync("make", ["-C", srcDir, `APPDIR=${relApp}`, `PREFIX=${relPrefix}`, "install"], {
    encoding: "utf8",
    env: makeEnv,
  });
  assert.equal(installRes.status, 0, installRes.stderr);

  const expectedAbsApp = path.join(fs.realpathSync(srcDir), "@rel $apps", "RexPhone.app", "Contents/Resources/rexphone");
  const symlinkPath = path.join(srcDir, "rel $prefix", "bin/rexphone");
  const linkTarget = fs.readlinkSync(symlinkPath);
  assert.equal(path.isAbsolute(linkTarget), true);
  assert.equal(linkTarget, expectedAbsApp);

  const runFromElsewhere = spawnSync(symlinkPath, [], { cwd: os.tmpdir(), encoding: "utf8" });
  assert.equal(runFromElsewhere.status, 0, runFromElsewhere.stderr);
  assert.equal(runFromElsewhere.stdout.trim(), "ok");

  const uninstallRes = spawnSync("make", ["-C", srcDir, `APPDIR=${relApp}`, `PREFIX=${relPrefix}`, "uninstall"], {
    encoding: "utf8",
    env: makeEnv,
  });
  assert.equal(uninstallRes.status, 0, uninstallRes.stderr);
  assert.equal(fs.existsSync(path.join(srcDir, "@rel $apps", "RexPhone.app")), false);
  assert.equal(fs.existsSync(symlinkPath), false);
});

test("lua/rexphone.lua routes all palette actions through rexphone open with reuse support", () => {
  const lua = fs.readFileSync(path.join(REX_ROOT, "lua/rexphone.lua"), "utf8");
  assert.doesNotMatch(lua, /rex\.session\.new_split/);
  assert.doesNotMatch(lua, /rex\.session\.new_window/);
  assert.match(lua, /local function open_via_cli/);
  assert.match(lua, /--reuse=/);
  assert.equal((lua.match(/return open_via_cli\(/g) ?? []).length, 3);
  assert.match(lua, /local defaults = \{[\s\S]*?\bkey = false,/);
  assert.match(lua, /if opts\.key then\s+rex\.bind\(opts\.key, "rexphone_pick"\)\s+end/);
  assert.doesNotMatch(lua, /shift\+cmd\+p/i);
});

test("bin/rexphone-pane exits cleanly without calling /panes/close on 410 tombstone or reused blockId", async (t) => {
  const work = mkTmpDir(t, "rexphone-pane-exit-");
  const homeDir = path.join(work, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, "token"), "a".repeat(64), { mode: 0o600 });

  let mode = "reused";
  let closeCalls = 0;
  let postPanesCalls = 0;
  let registered = false;

  const mockApp = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && req.url === "/panes") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ panes: registered ? [{ blockId: "block-live" }] : [] }));
      return;
    }
    if (req.method === "POST" && req.url === "/panes") {
      postPanesCalls++;
      if (mode === "reused") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ blockId: "block-existing", reused: true }));
        return;
      }
      if (postPanesCalls === 1) {
        registered = true;
        setTimeout(() => {
          registered = false;
        }, 100);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ blockId: body.blockId }));
        return;
      }
      res.writeHead(410, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ closed: true, blockId: body.blockId, error: "pane was closed" }));
      return;
    }
    if (req.method === "POST" && req.url === "/panes/close") {
      closeCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ closed: body.blockId }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockApp.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mockApp.close(resolve)));

  const port = String(mockApp.address().port);
  const paneBin = path.join(REX_ROOT, "bin/rexphone-pane");
  const runPane = (blockId) =>
    new Promise((resolve, reject) => {
      const child = spawn("bash", [paneBin, "--url", "https://example.com/view", "--reuse", "slot-1"], {
        env: {
          ...process.env,
          REXPHONE_HOME: homeDir,
          REXPHONE_PORT: port,
          REX_BLOCK: blockId,
          REX_SESSION: "sess-test",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`rexphone-pane (${blockId}) did not exit in time`));
      }, 8_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

  const reusedCode = await runPane("block-second");
  assert.equal(reusedCode, 0);
  assert.equal(closeCalls, 0);

  mode = "tombstone";
  postPanesCalls = 0;
  closeCalls = 0;
  const tombstoneCode = await runPane("block-live");
  assert.equal(tombstoneCode, 0);
  assert.equal(postPanesCalls, 2);
  assert.equal(closeCalls, 0);
});

test("bin/rexphone open --url --reuse resolves to winning blockId on concurrent reuse race", async (t) => {
  const work = mkTmpDir(t, "rexphone-open-race-");
  const homeDir = path.join(work, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, "token"), "b".repeat(64), { mode: 0o600 });

  const stubRex = path.join(work, "rex");
  fs.writeFileSync(
    stubRex,
    `#!/bin/bash\nprintf '{"block_ids":["block-loser"]}\\n'\n`,
    { mode: 0o755 },
  );

  const taggedUrl =
    "https://app.lusor.ai/live/race?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones";
  let getPanesCalls = 0;

  const mockApp = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/panes") {
      getPanesCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (getPanesCalls === 1) {
        res.end(JSON.stringify({ panes: [] }));
        return;
      }
      res.end(JSON.stringify({
        panes: [
          {
            blockId: "block-winner",
            reuseKey: "k",
            url: taggedUrl,
            hasControl: false,
            visible: true,
          },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockApp.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mockApp.close(resolve)));

  const cli = path.join(REX_ROOT, "bin/rexphone");
  const env = {
    ...process.env,
    REXPHONE_HOME: homeDir,
    REXPHONE_PORT: String(mockApp.address().port),
    REX_BIN_DIR: "",
    REX_BIN: stubRex,
    REX_BLOCK: "block-anchor",
    REX_SESSION: "sess-race",
  };

  const runCli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn("bash", [cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`rexphone open timed out: ${stderr}`));
      }, 5_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ status: code, stdout, stderr });
      });
    });

  const plainRes = await runCli(["open", "--url", "https://app.lusor.ai/live/race", "--reuse=k", "--focus=false"]);
  assert.equal(plainRes.status, 0, plainRes.stderr);
  assert.equal(plainRes.stdout.trim(), "block-winner");

  getPanesCalls = 0;
  const jsonRes = await runCli(["open", "--url", "https://app.lusor.ai/live/race", "--reuse=k", "--focus=false", "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.blockId, "block-winner");
  assert.equal(parsed.reuseKey, "k");
});

test("bin/rexphone augments minimal GUI PATH without overriding explicit caller PATH", (t) => {
  const work = mkTmpDir(t, "rexphone-path-");
  const fakeHome = path.join(work, "home");
  const localBin = path.join(fakeHome, ".local/bin");
  const customBin = path.join(work, "custom-bin");
  const pathLog = path.join(work, "child-path.txt");
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(customBin, { recursive: true });

  const jqPath = execFileSync("bash", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
  const q = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(path.join(localBin, "node"), `#!/bin/sh\nexec ${q(process.execPath)} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(localBin, "jq"), `#!/bin/sh\nexec ${q(jqPath)} "$@"\n`, { mode: 0o755 });

  const cli = path.join(REX_ROOT, "bin/rexphone");
  const minimalRes = spawnSync("/bin/bash", [cli, "devices", "--json", "--local-only"], {
    encoding: "utf8",
    timeout: 10_000,
    env: {
      HOME: fakeHome,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      REXPHONE_HOME: path.join(fakeHome, ".rexphone"),
    },
  });
  assert.equal(minimalRes.status, 0, minimalRes.stderr);
  const minimalParsed = JSON.parse(minimalRes.stdout);
  assert.ok(Array.isArray(minimalParsed.phones));

  fs.writeFileSync(
    path.join(customBin, "node"),
    `#!/bin/sh\nprintf '%s' "$PATH" > ${q(pathLog)}\nprintf '{"phones":[],"cloud":{"status":"disabled"},"urls":{"phones":""}}\\n'\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(customBin, "jq"), `#!/bin/sh\nexec ${q(jqPath)} "$@"\n`, { mode: 0o755 });

  const customRes = spawnSync("/bin/bash", [cli, "devices", "--json", "--local-only"], {
    encoding: "utf8",
    timeout: 10_000,
    env: {
      HOME: fakeHome,
      PATH: `${customBin}:/usr/bin:/bin`,
      REXPHONE_HOME: path.join(fakeHome, ".rexphone"),
    },
  });
  assert.equal(customRes.status, 0, customRes.stderr);
  const childPath = fs.readFileSync(pathLog, "utf8").split(":");
  assert.equal(childPath[0], customBin);
  for (const expectedDir of [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(fakeHome, ".local/bin"),
    path.join(fakeHome, ".volta/bin"),
    path.join(fakeHome, ".asdf/shims"),
    path.join(fakeHome, ".local/share/mise/shims"),
  ]) {
    assert.ok(childPath.includes(expectedDir), `expected ${expectedDir} in exported PATH`);
  }

  const optOutRes = spawnSync("/bin/bash", [cli, "devices", "--json", "--local-only"], {
    encoding: "utf8",
    timeout: 10_000,
    env: {
      HOME: fakeHome,
      PATH: `${customBin}:/usr/bin:/bin`,
      REXPHONE_HOME: path.join(fakeHome, ".rexphone"),
      REXPHONE_NO_PATH_AUGMENT: "1",
    },
  });
  assert.equal(optOutRes.status, 0, optOutRes.stderr);
  assert.equal(fs.readFileSync(pathLog, "utf8"), `${customBin}:/usr/bin:/bin`);
});

test("lua/rexphone.lua surfaces list_devices errors instead of masking them as empty", () => {
  const lua = fs.readFileSync(path.join(REX_ROOT, "lua/rexphone.lua"), "utf8");
  assert.match(lua, /local data, err = list_devices\(\)/);
  assert.match(lua, /id = "__error__"/);
  assert.match(lua, /title = "Could not list phones"/);
  assert.match(lua, /detail = "Run rexphone doctor"/);
  assert.match(lua, /choice == "__error__"/);
  assert.match(lua, /allow_other = true/);
});

test("skills/rexphone/SKILL.md has valid frontmatter, required flags, UTM tags, and no USB-only claim", () => {
  const skillPath = path.join(REX_ROOT, "skills/rexphone/SKILL.md");
  const text = fs.readFileSync(skillPath, "utf8");
  const fmMatch = text.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(fmMatch, "missing YAML frontmatter in skills/rexphone/SKILL.md");
  const fm = fmMatch[1];
  assert.match(fm, /^name:\s*rexphone\s*$/m);
  const descMatch = fm.match(/^description:\s*(.+)$/m);
  assert.ok(descMatch && descMatch[1].trim().length >= 30, "frontmatter description must be non-empty");

  for (const token of [
    "--focus=false",
    "--reuse",
    "--local-only",
    "--url",
    "REX_BLOCK",
    "--device",
    "--wda-url",
    "--split=",
    "--tab",
    "--ratio",
    "--title",
    "--json",
    "-b",
    "rexphone devices",
    "rexphone open",
    "rexphone ls",
    "rexphone focus",
    "rexphone screenshot",
    "rexphone close",
    "rexphone doctor",
  ]) {
    assert.ok(text.includes(token), `expected ${token} in skills/rexphone/SKILL.md`);
  }

  const appLinks = text.match(/https:\/\/app\.lusor\.ai\/[^\s)"'>]+/g) ?? [];
  assert.ok(appLinks.length > 0, "expected at least one app.lusor.ai link");
  for (const raw of appLinks) {
    const parsed = new URL(raw);
    assert.equal(parsed.searchParams.get("utm_source"), "rex", `missing utm_source on ${raw}`);
    assert.equal(parsed.searchParams.get("utm_medium"), "integration", `missing utm_medium on ${raw}`);
    assert.equal(parsed.searchParams.get("utm_campaign"), "lusor-phones", `missing utm_campaign on ${raw}`);
  }

  assert.doesNotMatch(text, /\busb[- ]only\b/i);
});

test("install.sh and uninstall.sh manage SKILLDIR/rexphone symlink safely without clobbering user files", (t) => {
  const work = mkTmpDir(t, "rexphone-skill-install-");
  const realWork = fs.realpathSync(work);
  const stubBin = path.join(work, "stub-bin");
  fs.mkdirSync(stubBin, { recursive: true });

  fs.writeFileSync(path.join(stubBin, "uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, "sw_vers"), "#!/bin/sh\necho 15.0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, "xcode-select"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, "xcrun"), "#!/bin/sh\necho /usr/bin/swiftc\n", { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, "pkill"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(stubBin, "rex"),
    `#!/bin/sh
case "$1" in
  version) echo "rex 1.0.2" ;;
  *) exit 0 ;;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(stubBin, "make"),
    `#!/bin/sh
set -eu
action=""
for arg in "$@"; do
  case "$arg" in install|uninstall) action="$arg" ;; esac
done
if [ "$action" = "install" ]; then
  mkdir -p -- "$APPDIR/RexPhone.app/Contents/Resources/skills/rexphone" "$PREFIX/bin"
  printf 'name: rexphone\\n' > "$APPDIR/RexPhone.app/Contents/Resources/skills/rexphone/SKILL.md"
  printf '#!/bin/sh\\nexit 0\\n' > "$APPDIR/RexPhone.app/Contents/Resources/rexphone"
  chmod +x "$APPDIR/RexPhone.app/Contents/Resources/rexphone"
  ln -sfn -- "$APPDIR/RexPhone.app/Contents/Resources/rexphone" "$PREFIX/bin/rexphone"
elif [ "$action" = "uninstall" ]; then
  rm -rf -- "$APPDIR/RexPhone.app" "$PREFIX/bin/rexphone"
fi
`,
    { mode: 0o755 },
  );

  const appDir = path.join(realWork, "apps");
  const prefix = path.join(realWork, "local");
  const homeDir = path.join(realWork, "rexphone-home");
  const configFile = path.join(realWork, "rex-config/init.lua");
  const relSkillDir = "./rel-skills";
  const absSkillDir = path.join(realWork, "rel-skills");
  const skillLink = path.join(absSkillDir, "rexphone");
  const expectedTarget = path.join(realWork, "apps/RexPhone.app/Contents/Resources/skills/rexphone");

  const baseEnv = {
    ...process.env,
    PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ""}`,
    APPDIR: appDir,
    PREFIX: prefix,
    SKILLDIR: relSkillDir,
    REXPHONE_HOME: homeDir,
    REX_CONFIG: configFile,
    REX_BIN: path.join(stubBin, "rex"),
  };

  const installRes = spawnSync("bash", [path.join(REX_ROOT, "install.sh")], {
    cwd: work,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.equal(installRes.status, 0, installRes.stderr);
  assert.equal(fs.lstatSync(skillLink).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(skillLink), expectedTarget);
  assert.ok(fs.existsSync(path.join(skillLink, "SKILL.md")));
  assert.match(installRes.stdout, /Installed agent skill at /);

  const staleTarget = path.join(realWork, "stale-skill");
  fs.mkdirSync(staleTarget, { recursive: true });
  fs.unlinkSync(skillLink);
  fs.symlinkSync(staleTarget, skillLink);
  const reinstallRes = spawnSync("bash", [path.join(REX_ROOT, "install.sh")], {
    cwd: work,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.equal(reinstallRes.status, 0, reinstallRes.stderr);
  assert.equal(fs.lstatSync(skillLink).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(skillLink), expectedTarget);

  const uninstallRes = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: work,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.equal(uninstallRes.status, 0, uninstallRes.stderr);
  assert.equal(fs.existsSync(skillLink), false);
  assert.throws(() => fs.lstatSync(skillLink));

  const unrelatedTarget = path.join(work, "other-skill");
  fs.mkdirSync(unrelatedTarget, { recursive: true });
  fs.symlinkSync(unrelatedTarget, skillLink);
  const uninstallUnrelated = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: work,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.equal(uninstallUnrelated.status, 0, uninstallUnrelated.stderr);
  assert.equal(fs.lstatSync(skillLink).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(skillLink), unrelatedTarget);
  fs.unlinkSync(skillLink);

  const otherInstallSkill = path.join(realWork, "other-install/RexPhone.app/Contents/Resources/skills/rexphone");
  fs.mkdirSync(otherInstallSkill, { recursive: true });
  fs.symlinkSync(otherInstallSkill, skillLink);
  const uninstallOtherInstallSkill = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: work,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.equal(uninstallOtherInstallSkill.status, 0, uninstallOtherInstallSkill.stderr);
  assert.equal(fs.readlinkSync(skillLink), otherInstallSkill);
  fs.unlinkSync(skillLink);

  fs.mkdirSync(skillLink, { recursive: true });
  const sentinel = path.join(skillLink, "custom.txt");
  fs.writeFileSync(sentinel, "keep-me\n");

  const installRealDir = spawnSync("bash", [path.join(REX_ROOT, "install.sh")], {
    cwd: work,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.equal(installRealDir.status, 0, installRealDir.stderr);
  assert.match(installRealDir.stderr, /already exists and is not a symlink/);
  assert.doesNotMatch(installRealDir.stdout, /Installed agent skill at /);
  assert.equal(fs.lstatSync(skillLink).isDirectory(), true);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "keep-me\n");

  const uninstallRealDir = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: work,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.equal(uninstallRealDir.status, 0, uninstallRealDir.stderr);
  assert.equal(fs.lstatSync(skillLink).isDirectory(), true);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "keep-me\n");

  fs.writeFileSync(
    path.join(stubBin, "make"),
    `#!/bin/sh
set -eu
action=""
for arg in "$@"; do
  case "$arg" in install|uninstall) action="$arg" ;; esac
done
if [ "$action" = "install" ]; then
  mkdir -p -- "$APPDIR/RexPhone.app/Contents/Resources/skills/rexphone" "$PREFIX/bin"
  printf 'name: rexphone\\n' > "$APPDIR/RexPhone.app/Contents/Resources/skills/rexphone/SKILL.md"
  printf '#!/bin/sh\\necho "RexPhone is not running" >&2\\nexit 1\\n' > "$APPDIR/RexPhone.app/Contents/Resources/rexphone"
  chmod +x "$APPDIR/RexPhone.app/Contents/Resources/rexphone"
  ln -sfn -- "$APPDIR/RexPhone.app/Contents/Resources/rexphone" "$PREFIX/bin/rexphone"
elif [ "$action" = "uninstall" ]; then
  rm -rf -- "$APPDIR/RexPhone.app" "$PREFIX/bin/rexphone"
fi
`,
    { mode: 0o755 },
  );

  const dirA = path.join(realWork, "dir-a");
  const dirB = path.join(realWork, "dir-b");
  const fakeHome = path.join(realWork, "fake-home");
  const crossHome = path.join(realWork, "cross-home");
  const crossCfg = path.join(realWork, "cross-rex/init.lua");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const relApp = './@rel $apps "q"';
  const relPref = './rel $pref "t"';
  const relSkill = './rel $skills "s"';
  const relEnv = {
    ...process.env,
    HOME: fakeHome,
    PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ""}`,
    APPDIR: relApp,
    PREFIX: relPref,
    SKILLDIR: relSkill,
    REXPHONE_HOME: crossHome,
    REX_CONFIG: crossCfg,
    REX_BIN: path.join(stubBin, "rex"),
  };

  const bKeepApp = path.join(dirB, relApp, "keep.txt");
  const bKeepBin = path.join(dirB, relPref, "bin/other");
  const bKeepSkill = path.join(dirB, relSkill, "other.txt");
  fs.mkdirSync(path.dirname(bKeepApp), { recursive: true });
  fs.mkdirSync(path.dirname(bKeepBin), { recursive: true });
  fs.mkdirSync(path.dirname(bKeepSkill), { recursive: true });
  fs.writeFileSync(bKeepApp, "keep-app\n");
  fs.writeFileSync(bKeepBin, "keep-bin\n");
  fs.writeFileSync(bKeepSkill, "keep-skill\n");

  const instA = spawnSync("bash", [path.join(REX_ROOT, "install.sh")], { cwd: dirA, encoding: "utf8", env: relEnv });
  assert.equal(instA.status, 0, instA.stderr);
  assert.ok(fs.existsSync(path.join(dirA, relApp, "RexPhone.app")));
  assert.equal(fs.lstatSync(path.join(dirA, relPref, "bin/rexphone")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(dirA, relSkill, "rexphone")).isSymbolicLink(), true);

  const bDecoyApp = path.join(dirB, relApp, "RexPhone.app");
  fs.mkdirSync(bDecoyApp, { recursive: true });
  fs.writeFileSync(path.join(bDecoyApp, "unrelated.txt"), "stay\n");
  const ambigRes = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], { cwd: dirB, encoding: "utf8", env: relEnv });
  assert.notEqual(ambigRes.status, 0);
  assert.match(ambigRes.stderr, /ambiguous/i);
  assert.ok(fs.existsSync(path.join(dirA, relApp, "RexPhone.app")));
  assert.equal(fs.readFileSync(path.join(bDecoyApp, "unrelated.txt"), "utf8"), "stay\n");
  fs.rmSync(bDecoyApp, { recursive: true, force: true });

  const manifestPath = path.join(crossHome, "install.json");
  fs.chmodSync(manifestPath, 0o666);
  const untrustedRes = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], { cwd: dirB, encoding: "utf8", env: relEnv });
  assert.notEqual(untrustedRes.status, 0);
  assert.match(untrustedRes.stderr, /untrusted/i);
  assert.ok(fs.existsSync(path.join(dirA, relApp, "RexPhone.app")));
  fs.chmodSync(manifestPath, 0o600);

  const uninstB = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], { cwd: dirB, encoding: "utf8", env: relEnv });
  assert.equal(uninstB.status, 0, uninstB.stderr);
  assert.equal(fs.existsSync(path.join(dirA, relApp, "RexPhone.app")), false);
  assert.equal(fs.existsSync(path.join(dirA, relPref, "bin/rexphone")), false);
  assert.throws(() => fs.lstatSync(path.join(dirA, relSkill, "rexphone")));
  assert.equal(fs.existsSync(manifestPath), false);
  assert.equal(fs.readFileSync(bKeepApp, "utf8"), "keep-app\n");
  assert.equal(fs.readFileSync(bKeepBin, "utf8"), "keep-bin\n");
  assert.equal(fs.readFileSync(bKeepSkill, "utf8"), "keep-skill\n");

  assert.equal(spawnSync("bash", [path.join(REX_ROOT, "install.sh")], { cwd: dirA, encoding: "utf8", env: relEnv }).status, 0);
  const unsetEnv = { ...relEnv };
  delete unsetEnv.APPDIR;
  delete unsetEnv.PREFIX;
  delete unsetEnv.SKILLDIR;
  const uninstUnset = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], { cwd: dirB, encoding: "utf8", env: unsetEnv });
  assert.equal(uninstUnset.status, 0, uninstUnset.stderr);
  assert.equal(fs.existsSync(path.join(dirA, relApp, "RexPhone.app")), false);
  assert.equal(fs.existsSync(path.join(dirA, relPref, "bin/rexphone")), false);
  assert.throws(() => fs.lstatSync(path.join(dirA, relSkill, "rexphone")));
  assert.equal(fs.readFileSync(bKeepApp, "utf8"), "keep-app\n");
});

test("uninstall.sh refuses unowned CLI and app targets across default, relative, absolute, and no-node paths", (t) => {
  const work = mkTmpDir(t, "rexphone-uninstall-ownership-");
  const realWork = fs.realpathSync(work);
  const stubBin = path.join(realWork, "stub-bin");
  fs.mkdirSync(stubBin, { recursive: true });

  fs.writeFileSync(path.join(stubBin, "uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, "sw_vers"), "#!/bin/sh\necho 15.0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, "xcode-select"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, "xcrun"), "#!/bin/sh\necho /usr/bin/swiftc\n", { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, "rex"), "#!/bin/sh\ncase \"$1\" in version) echo 'rex 1.0.2' ;; *) exit 0 ;; esac\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(stubBin, "make"),
    `#!/bin/sh
set -eu
action=""
for arg in "$@"; do
  case "$arg" in install|uninstall) action="$arg" ;; esac
done
if [ "$action" = "install" ]; then
  mkdir -p -- "$APPDIR/RexPhone.app/Contents/Resources/skills/rexphone" "$PREFIX/bin"
  printf 'name: rexphone\\n' > "$APPDIR/RexPhone.app/Contents/Resources/skills/rexphone/SKILL.md"
  printf '#!/bin/sh\\necho "RexPhone is not running" >&2\\nexit 1\\n' > "$APPDIR/RexPhone.app/Contents/Resources/rexphone"
  chmod +x "$APPDIR/RexPhone.app/Contents/Resources/rexphone"
  ln -sfn -- "$APPDIR/RexPhone.app/Contents/Resources/rexphone" "$PREFIX/bin/rexphone"
elif [ "$action" = "uninstall" ]; then
  rm -rf -- "$APPDIR/RexPhone.app" "$PREFIX/bin/rexphone"
fi
`,
    { mode: 0o755 },
  );

  const dirA = path.join(realWork, "dir-a");
  const dirB = path.join(realWork, "dir-b");
  const fakeHome = path.join(realWork, "home");
  const homeDir = path.join(fakeHome, ".rexphone");
  const configFile = path.join(fakeHome, ".config/rex/init.lua");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const relApp = "./rel-apps";
  const absApp = path.join(dirA, "rel-apps");
  const defaultPrefix = path.join(fakeHome, ".local");
  const defaultCli = path.join(defaultPrefix, "bin/rexphone");
  const defaultSkill = path.join(fakeHome, ".agents/skills/rexphone");
  const installedApp = path.join(absApp, "RexPhone.app");
  const installedCliTarget = path.join(installedApp, "Contents/Resources/rexphone");

  const baseEnv = {
    ...process.env,
    HOME: fakeHome,
    PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ""}`,
    REXPHONE_HOME: homeDir,
    REX_CONFIG: configFile,
    REX_BIN: path.join(stubBin, "rex"),
  };
  delete baseEnv.APPDIR;
  delete baseEnv.PREFIX;
  delete baseEnv.SKILLDIR;

  const installRes = spawnSync("bash", [path.join(REX_ROOT, "install.sh")], {
    cwd: dirA,
    encoding: "utf8",
    env: { ...baseEnv, APPDIR: relApp },
  });
  assert.equal(installRes.status, 0, installRes.stderr);
  assert.equal(fs.readlinkSync(defaultCli), installedCliTarget);

  const ranMarker = path.join(realWork, "unowned-cli-ran");
  const trapBody = `#!/bin/sh\necho ran > ${JSON.stringify(ranMarker)}\nexit 0\n`;
  fs.unlinkSync(defaultCli);
  fs.writeFileSync(defaultCli, trapBody, { mode: 0o755 });

  for (const [label, extraEnv] of [
    ["default unset", {}],
    ["relative APPDIR + default PREFIX", { APPDIR: relApp }],
    ["explicit absolute", { APPDIR: absApp, PREFIX: defaultPrefix }],
  ]) {
    const res = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
      cwd: dirB,
      encoding: "utf8",
      env: { ...baseEnv, ...extraEnv },
    });
    assert.notEqual(res.status, 0, `${label}: must refuse replaced CLI file`);
    assert.match(res.stderr, /unverified PREFIX/i, `${label}: expected unverified PREFIX error`);
    assert.equal(fs.existsSync(ranMarker), false, `${label}: replaced CLI must never run`);
    assert.equal(fs.readFileSync(defaultCli, "utf8"), trapBody, `${label}: replaced CLI must stay untouched`);
    assert.ok(fs.existsSync(installedApp), `${label}: installed app must stay untouched`);
  }

  const foreignCli = path.join(realWork, "foreign-rexphone");
  fs.writeFileSync(foreignCli, trapBody, { mode: 0o755 });
  fs.unlinkSync(defaultCli);
  fs.symlinkSync(foreignCli, defaultCli);
  const foreignLinkRes = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: dirB,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.notEqual(foreignLinkRes.status, 0);
  assert.match(foreignLinkRes.stderr, /unverified PREFIX/i);
  assert.equal(fs.existsSync(ranMarker), false);
  assert.equal(fs.readlinkSync(defaultCli), foreignCli);

  fs.unlinkSync(defaultCli);
  fs.symlinkSync(installedCliTarget, defaultCli);

  const replacedApp = path.join(realWork, "replaced-apps");
  const unownedBundle = path.join(replacedApp, "RexPhone.app");
  fs.mkdirSync(unownedBundle, { recursive: true });
  fs.writeFileSync(path.join(unownedBundle, "keep.txt"), "foreign-app\n");
  const absAppRes = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: dirB,
    encoding: "utf8",
    env: { ...baseEnv, APPDIR: replacedApp, PREFIX: path.join(realWork, "empty-prefix") },
  });
  assert.notEqual(absAppRes.status, 0);
  assert.match(absAppRes.stderr, /unverified APPDIR/i);
  assert.equal(fs.readFileSync(path.join(unownedBundle, "keep.txt"), "utf8"), "foreign-app\n");

  const defaultHomeApp = path.join(fakeHome, "Applications/RexPhone.app");
  fs.mkdirSync(defaultHomeApp, { recursive: true });
  fs.writeFileSync(path.join(defaultHomeApp, "keep.txt"), "default-foreign-app\n");
  const defAppRes = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: dirB,
    encoding: "utf8",
    env: { ...baseEnv, REXPHONE_HOME: path.join(realWork, "no-manifest-home") },
  });
  assert.notEqual(defAppRes.status, 0);
  assert.match(defAppRes.stderr, /unverified APPDIR/i);
  assert.equal(fs.readFileSync(path.join(defaultHomeApp, "keep.txt"), "utf8"), "default-foreign-app\n");
  fs.rmSync(defaultHomeApp, { recursive: true, force: true });

  const validCrossRes = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: dirB,
    encoding: "utf8",
    env: baseEnv,
  });
  assert.equal(validCrossRes.status, 0, validCrossRes.stderr);
  assert.equal(fs.existsSync(installedApp), false);
  assert.equal(fs.existsSync(defaultCli), false);
  assert.throws(() => fs.lstatSync(defaultSkill));
  assert.equal(fs.existsSync(path.join(homeDir, "install.json")), false);

  const noNodeBin = path.join(realWork, "no-node-bin");
  fs.mkdirSync(noNodeBin, { recursive: true });
  for (const name of ["bash", "sh", "dirname", "basename", "readlink", "grep", "mktemp", "rm", "cat", "mkdir", "chmod", "ln", "jq"]) {
    const found = spawnSync("sh", ["-c", 'command -v "$1"', "_", name], { encoding: "utf8" });
    if (found.status === 0) {
      const binPath = found.stdout.trim();
      if (binPath) fs.symlinkSync(binPath, path.join(noNodeBin, name));
    }
  }
  fs.symlinkSync(path.join(stubBin, "make"), path.join(noNodeBin, "make"));
  fs.symlinkSync(path.join(stubBin, "rex"), path.join(noNodeBin, "rex"));

  const noNodeEnv = {
    ...baseEnv,
    PATH: noNodeBin,
    REXPHONE_HOME: path.join(realWork, "no-node-home"),
  };

  const nnAppDir = path.join(fakeHome, "Applications");
  const nnAppBundle = path.join(nnAppDir, "RexPhone.app");
  fs.mkdirSync(path.join(nnAppBundle, "Contents/Resources/skills/rexphone"), { recursive: true });
  fs.writeFileSync(path.join(nnAppBundle, "Contents/Resources/skills/rexphone/SKILL.md"), "name: rexphone\n");
  const nnAppCli = path.join(nnAppBundle, "Contents/Resources/rexphone");
  fs.writeFileSync(nnAppCli, "#!/bin/sh\necho 'RexPhone is not running' >&2\nexit 1\n", { mode: 0o755 });
  fs.mkdirSync(path.join(defaultPrefix, "bin"), { recursive: true });
  fs.writeFileSync(defaultCli, trapBody, { mode: 0o755 });

  const nnBadCli = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: dirB,
    encoding: "utf8",
    env: noNodeEnv,
  });
  assert.notEqual(nnBadCli.status, 0);
  assert.match(nnBadCli.stderr, /unverified PREFIX/i);
  assert.equal(fs.existsSync(ranMarker), false);
  assert.equal(fs.readFileSync(defaultCli, "utf8"), trapBody);
  assert.ok(fs.existsSync(nnAppBundle));

  const nnBadApp = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: dirB,
    encoding: "utf8",
    env: { ...noNodeEnv, APPDIR: replacedApp, PREFIX: path.join(realWork, "empty-prefix") },
  });
  assert.notEqual(nnBadApp.status, 0);
  assert.match(nnBadApp.stderr, /unverified APPDIR/i);
  assert.equal(fs.readFileSync(path.join(unownedBundle, "keep.txt"), "utf8"), "foreign-app\n");

  fs.unlinkSync(defaultCli);
  fs.symlinkSync(nnAppCli, defaultCli);
  fs.mkdirSync(path.dirname(defaultSkill), { recursive: true });
  fs.symlinkSync(path.join(nnAppBundle, "Contents/Resources/skills/rexphone"), defaultSkill);
  const nnValid = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: dirB,
    encoding: "utf8",
    env: noNodeEnv,
  });
  assert.equal(nnValid.status, 0, nnValid.stderr);
  assert.equal(fs.existsSync(nnAppBundle), false);
  assert.equal(fs.existsSync(defaultCli), false);
  assert.throws(() => fs.lstatSync(defaultSkill));
});

test("uninstall.sh refuses lexically-matching symlink to a different inert file with and without node", (t) => {
  const work = mkTmpDir(t, "rexphone-uninstall-symlink-id-");
  const realWork = fs.realpathSync(work);
  const stubBin = path.join(realWork, "stub-bin");
  fs.mkdirSync(stubBin, { recursive: true });
  fs.writeFileSync(path.join(stubBin, "rex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    path.join(stubBin, "make"),
    `#!/bin/sh
set -eu
for arg in "$@"; do
  if [ "$arg" = "uninstall" ]; then
    rm -rf -- "$APPDIR/RexPhone.app" "$PREFIX/bin/rexphone"
  fi
done
`,
    { mode: 0o755 },
  );

  const fakeHome = path.join(realWork, "home");
  const appDir = path.join(fakeHome, "Applications");
  const appBundle = path.join(appDir, "RexPhone.app");
  const expectedCli = path.join(appBundle, "Contents/Resources/rexphone");
  const expectedSkill = path.join(appBundle, "Contents/Resources/skills/rexphone");
  const prefix = path.join(fakeHome, ".local");
  const cliLink = path.join(prefix, "bin/rexphone");
  const skillLink = path.join(fakeHome, ".agents/skills/rexphone");

  fs.mkdirSync(expectedSkill, { recursive: true });
  fs.writeFileSync(path.join(expectedSkill, "SKILL.md"), "name: rexphone\n");
  fs.writeFileSync(expectedCli, "inert-owned\n", { mode: 0o644 });
  fs.mkdirSync(path.dirname(cliLink), { recursive: true });
  fs.mkdirSync(path.dirname(skillLink), { recursive: true });

  const otherRoot = path.join(realWork, "other-root");
  const otherSub = path.join(otherRoot, "sub");
  const otherInert = path.join(otherRoot, "RexPhone.app/Contents/Resources/rexphone");
  fs.mkdirSync(otherSub, { recursive: true });
  fs.mkdirSync(path.dirname(otherInert), { recursive: true });
  fs.writeFileSync(otherInert, "inert-unrelated\n", { mode: 0o644 });

  const hopLink = path.join(appDir, "hop");
  fs.symlinkSync(otherSub, hopLink);
  const trickyTarget = `${appDir}/hop/../RexPhone.app/Contents/Resources/rexphone`;
  fs.symlinkSync(trickyTarget, cliLink);
  fs.symlinkSync(expectedSkill, skillLink);
  assert.equal(fs.readFileSync(cliLink, "utf8"), "inert-unrelated\n");

  const nodeEnv = {
    ...process.env,
    HOME: fakeHome,
    PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ""}`,
    REXPHONE_HOME: path.join(fakeHome, ".rexphone"),
    REX_CONFIG: path.join(fakeHome, ".config/rex/init.lua"),
    REX_BIN: path.join(stubBin, "rex"),
  };
  delete nodeEnv.APPDIR;
  delete nodeEnv.PREFIX;
  delete nodeEnv.SKILLDIR;

  const nodeRefuse = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: realWork,
    encoding: "utf8",
    env: nodeEnv,
  });
  assert.notEqual(nodeRefuse.status, 0, "node path must refuse symlink whose real destination differs");
  assert.match(nodeRefuse.stderr, /unverified PREFIX/i);
  assert.equal(fs.readlinkSync(cliLink), trickyTarget);
  assert.equal(fs.readFileSync(otherInert, "utf8"), "inert-unrelated\n");
  assert.ok(fs.existsSync(appBundle));

  const noNodeBin = path.join(realWork, "no-node-bin");
  fs.mkdirSync(noNodeBin, { recursive: true });
  for (const name of ["bash", "sh", "dirname", "basename", "readlink", "grep", "mktemp", "rm", "cat", "mkdir", "chmod", "ln", "jq"]) {
    const found = spawnSync("sh", ["-c", 'command -v "$1"', "_", name], { encoding: "utf8" });
    if (found.status === 0) {
      const binPath = found.stdout.trim();
      if (binPath) fs.symlinkSync(binPath, path.join(noNodeBin, name));
    }
  }
  fs.symlinkSync(path.join(stubBin, "make"), path.join(noNodeBin, "make"));
  fs.symlinkSync(path.join(stubBin, "rex"), path.join(noNodeBin, "rex"));
  const noNodeEnv = { ...nodeEnv, PATH: noNodeBin };

  const noNodeRefuse = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: realWork,
    encoding: "utf8",
    env: noNodeEnv,
  });
  assert.notEqual(noNodeRefuse.status, 0, "no-node path must refuse symlink whose real destination differs");
  assert.match(noNodeRefuse.stderr, /unverified PREFIX/i);
  assert.equal(fs.readlinkSync(cliLink), trickyTarget);
  assert.equal(fs.readFileSync(otherInert, "utf8"), "inert-unrelated\n");
  assert.ok(fs.existsSync(appBundle));

  fs.unlinkSync(cliLink);
  fs.symlinkSync(expectedCli, cliLink);
  const noNodeValid = spawnSync("bash", [path.join(REX_ROOT, "uninstall.sh")], {
    cwd: realWork,
    encoding: "utf8",
    env: noNodeEnv,
  });
  assert.equal(noNodeValid.status, 0, noNodeValid.stderr);
  assert.equal(fs.existsSync(appBundle), false);
  assert.throws(() => fs.lstatSync(cliLink));
  assert.throws(() => fs.lstatSync(skillLink));
  assert.equal(fs.readFileSync(otherInert, "utf8"), "inert-unrelated\n");
});
