import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  adbTextArgs,
  imageSize,
  jpegSize,
  mapEmulatorTouchPoint,
  mapPoint,
  orientedSize,
  parseAdbScreenSize,
  pngSize,
  validateAction,
} from "../bridge/device.mjs";
import {
  LusorRefusal,
  fetchPngBuffer,
  readBoundedBytes,
  resolveApiOrigin,
  tagAppUrl,
} from "../bridge/lusor.mjs";
import {
  androidLink,
  discoverAll,
  matchPhone,
  normalizeWdaUrl,
  parseAndroidDevices,
  parseWdaStatus,
} from "../bridge/phones.mjs";
import { createBridgeServer, encodeWsFrame, resolveCliTarget } from "../bridge/server.mjs";
import {
  createH264PacketParser,
  createJpegFrameParser,
  createPngFrameParser,
  encodeEmulatorTouchEvent,
  extractEmulatorFrame,
  extractEmulatorImageField,
  isJpeg,
  isPng,
  sendEmulatorTouchTap,
} from "../bridge/stream.mjs";

const WS_GUID = ["258EAFA5", "E914", "47DA", "95CA", "C5AB0DC85B11"].join("-");

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "latin1");
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, tag, data, crc]);
}

function makePng(width, height, extraPayloadBytes = 0) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const parts = [sig, makePngChunk("IHDR", ihdr)];
  if (extraPayloadBytes > 0) {
    parts.push(makePngChunk("IDAT", Buffer.alloc(extraPayloadBytes, 0x5a)));
  }
  parts.push(makePngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function makeJpegSegment(marker, payload) {
  const len = payload.length + 2;
  return Buffer.concat([
    Buffer.from([0xff, marker, (len >> 8) & 0xff, len & 0xff]),
    payload,
  ]);
}

function makeJpeg({ width = 320, height = 640, extraSegments = [], scanData = Buffer.from([0x12, 0x34]) } = {}) {
  const sof0 = Buffer.alloc(9);
  sof0[0] = 8;
  sof0.writeUInt16BE(height, 1);
  sof0.writeUInt16BE(width, 3);
  sof0[5] = 1;
  sof0[6] = 1;
  sof0[7] = 0x11;
  sof0[8] = 0;

  const sosHeader = Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...extraSegments,
    makeJpegSegment(0xc0, sof0),
    makeJpegSegment(0xda, sosHeader),
    scanData,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function makeH264Packet(flags, payload) {
  const header = Buffer.alloc(12);
  header.writeBigUInt64BE(flags, 0);
  header.writeUInt32BE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

function maskClientWsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const mask = randomBytes(4);
  const masked = Buffer.from(data);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
  const len = masked.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | (opcode & 0x0f), 0x80 | len]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  return Buffer.concat([header, mask, masked]);
}

function openRawWs({ port, path, host = `127.0.0.1:${port}`, headers = {} }) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const socket = net.connect(port, "127.0.0.1");
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const frames = [];
    const waiters = [];

    const flushWaiters = () => {
      while (waiters.length > 0) {
        const w = waiters[0];
        const idx = frames.findIndex(w.predicate);
        if (idx === -1) break;
        waiters.shift();
        const [match] = frames.splice(idx, 1);
        w.resolve(match);
      }
    };

    const parseWsFrames = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (buf.length < offset + len) return;
        const payload = Buffer.from(buf.subarray(offset, offset + len));
        buf = buf.subarray(offset + len);
        frames.push({ opcode, payload });
        flushWaiters();
      }
    };

    socket.on("error", reject);
    socket.on("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });

    socket.on("data", (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = buf.subarray(0, end).toString("utf8");
        buf = buf.subarray(end + 4);
        const statusLine = head.split("\r\n")[0];
        if (!statusLine.includes("101")) {
          resolve({ statusLine, socket, upgraded: false });
          return;
        }
        const expected = createHash("sha1")
          .update(`${key}${WS_GUID}`)
          .digest("base64");
        assert.ok(head.includes(`Sec-WebSocket-Accept: ${expected}`));
        upgraded = true;
        parseWsFrames();
        resolve({
          statusLine,
          upgraded: true,
          socket,
          nextFrame(predicate = () => true, timeoutMs = 4_000) {
            const idx = frames.findIndex(predicate);
            if (idx !== -1) {
              const [match] = frames.splice(idx, 1);
              return Promise.resolve(match);
            }
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const i = waiters.indexOf(entry);
                if (i !== -1) waiters.splice(i, 1);
                rej(new Error("timed out waiting for WebSocket frame"));
              }, timeoutMs);
              const entry = {
                predicate,
                resolve(frame) {
                  clearTimeout(timer);
                  res(frame);
                },
              };
              waiters.push(entry);
            });
          },
          sendPing(data) {
            socket.write(maskClientWsFrame(0x09, data));
          },
          close() {
            socket.destroy();
          },
        });
        return;
      }
      parseWsFrames();
    });
  });
}

function rawHttpExchange(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const chunks = [];
    socket.on("error", reject);
    socket.on("connect", () => socket.write(rawRequest));
    socket.on("data", (c) => chunks.push(c));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

test("createJpegFrameParser handles APP1/COM embedded EOI, byte stuffing, RST0..RST7, and 1-byte chunks", () => {
  const frames = [];
  let errors = 0;
  const parse = createJpegFrameParser(
    (frame) => frames.push(frame),
    () => { errors++; },
  );

  const rstScan = Buffer.concat([
    Buffer.from([0x11, 0xff, 0x00, 0x22]),
    Buffer.from([0xff, 0xd0, 0x33, 0xff, 0xd1, 0x44, 0xff, 0xd2, 0x55, 0xff, 0xd3]),
    Buffer.from([0xff, 0xff, 0xd4, 0x66, 0xff, 0xd5, 0xff, 0xd6, 0xff, 0xd7, 0xff, 0x00, 0xd9]),
  ]);

  const frame1 = makeJpeg({
    width: 720,
    height: 1560,
    extraSegments: [
      makeJpegSegment(0xe1, Buffer.from([0x45, 0x78, 0x69, 0x66, 0xff, 0xd9, 0x00, 0xff, 0xd8])),
      makeJpegSegment(0xfe, Buffer.from([0xff, 0xd9, 0x41, 0x42])),
    ],
    scanData: rstScan,
  });

  const frame2 = makeJpeg({
    width: 480,
    height: 854,
    extraSegments: [makeJpegSegment(0xfe, Buffer.from("second frame \xff\xd9 tail", "latin1"))],
    scanData: Buffer.from([0xaa, 0xff, 0x00, 0xbb]),
  });

  const combined = Buffer.concat([frame1, frame2]);
  for (let i = 0; i < combined.length; i++) {
    parse(combined.subarray(i, i + 1));
  }

  assert.equal(errors, 0);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], frame1);
  assert.deepEqual(frames[1], frame2);
  assert.equal(isJpeg(frames[0]), true);
  assert.deepEqual(jpegSize(frames[0]), { width: 720, height: 1560 });
  assert.deepEqual(jpegSize(frames[1]), { width: 480, height: 854 });
});

test("createJpegFrameParser rejects corrupt headers, invalid segment lengths, nested SOI, and oversized frames", () => {
  const expectError = (chunks) => {
    let errors = 0;
    const frames = [];
    const parse = createJpegFrameParser(
      (frame) => frames.push(frame),
      () => { errors++; },
    );
    for (const chunk of chunks) parse(chunk);
    assert.ok(errors >= 1);
    assert.equal(frames.length, 0);
  };

  expectError([Buffer.from([0x00, 0x00, 0xff, 0xd9])]);
  expectError([Buffer.from([0xff, 0xd8, 0x12, 0x34])]);
  expectError([Buffer.from([0xff, 0xd8, 0xff, 0x00])]);
  expectError([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x01])]);
  expectError([
    Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      makeJpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])),
      Buffer.from([0x01, 0xff, 0xd8]),
    ]),
  ]);

  let oversizeErrors = 0;
  const oversizeParse = createJpegFrameParser(
    () => assert.fail("oversized JPEG should not emit"),
    () => { oversizeErrors++; },
  );
  const sosPrefix = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    makeJpegSegment(0xda, Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])),
  ]);
  oversizeParse(sosPrefix);
  const filler = Buffer.alloc(1024 * 1024, 0x11);
  for (let i = 0; i < 33 && oversizeErrors === 0; i++) {
    oversizeParse(filler);
  }
  assert.ok(oversizeErrors >= 1);
});

test("createPngFrameParser parses multi-frame split chunks and rejects corrupt or oversized PNGs", () => {
  const frames = [];
  let errors = 0;
  const parse = createPngFrameParser(
    (png) => frames.push(png),
    () => { errors++; },
  );

  const p1 = makePng(1080, 2400, 128);
  const p2 = makePng(720, 1280, 64);
  const stream = Buffer.concat([p1, p2]);
  for (let i = 0; i < stream.length; i += 7) {
    parse(stream.subarray(i, i + 7));
  }

  assert.equal(errors, 0);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], p1);
  assert.deepEqual(frames[1], p2);
  assert.equal(isPng(frames[0]), true);

  let badErrors = 0;
  const badParse = createPngFrameParser(() => {}, () => { badErrors++; });
  badParse(Buffer.from("not-a-png-header"));
  assert.equal(badErrors, 1);

  let bigErrors = 0;
  const bigParse = createPngFrameParser(() => {}, () => { bigErrors++; });
  const badLen = Buffer.alloc(16);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(badLen, 0);
  badLen.writeUInt32BE(40 * 1024 * 1024, 8);
  badLen.write("IDAT", 12, "latin1");
  bigParse(badLen);
  assert.equal(bigErrors, 1);
});

test("createH264PacketParser gates on config + keyframe, appends AUD, and rejects malformed packets", () => {
  const CONFIG_FLAG = 1n << 63n;
  const KEY_FRAME_FLAG = 1n << 62n;
  const AUD = Buffer.from([0, 0, 0, 1, 0x09, 0xf0]);

  const emitted = [];
  let errors = 0;
  const parse = createH264PacketParser(
    (payload, isPicture) => emitted.push({ payload, isPicture }),
    () => { errors++; },
  );

  const sps = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f]);
  const pFrame = Buffer.from([0, 0, 1, 0x41, 0x9a, 0x01]);
  const iFrame = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84]);
  const sps2 = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28]);

  const stream = Buffer.concat([
    makeH264Packet(0n, pFrame),
    makeH264Packet(CONFIG_FLAG, sps),
    makeH264Packet(0n, pFrame),
    makeH264Packet(KEY_FRAME_FLAG, iFrame),
    makeH264Packet(0n, pFrame),
    makeH264Packet(CONFIG_FLAG, sps2),
  ]);

  for (let i = 0; i < stream.length; i += 5) {
    parse(stream.subarray(i, i + 5));
  }

  assert.equal(errors, 0);
  assert.equal(emitted.length, 4);
  assert.deepEqual(emitted[0], { payload: sps, isPicture: false });
  assert.deepEqual(emitted[1], { payload: Buffer.concat([iFrame, AUD]), isPicture: true });
  assert.deepEqual(emitted[2], { payload: Buffer.concat([pFrame, AUD]), isPicture: true });
  assert.deepEqual(emitted[3], { payload: sps2, isPicture: false });

  let badErrors = 0;
  const badParse = createH264PacketParser(() => {}, () => { badErrors++; });
  badParse(makeH264Packet(CONFIG_FLAG, Buffer.from([1, 2, 3, 4, 5])));
  assert.equal(badErrors, 1);

  let bigErrors = 0;
  const bigParse = createH264PacketParser(() => {}, () => { bigErrors++; });
  const header = Buffer.alloc(12);
  header.writeBigUInt64BE(0n, 0);
  header.writeUInt32BE(9 * 1024 * 1024, 8);
  bigParse(header);
  assert.equal(bigErrors, 1);
});

test("extractEmulatorImageField extracts protobuf field 4 across wire types and rejects malformed input", () => {
  const png = makePng(100, 200);
  const message = Buffer.concat([
    Buffer.from([0x08, 0x96, 0x01]),
    Buffer.from([0x11, 1, 2, 3, 4, 5, 6, 7, 8]),
    Buffer.from([0x1a, 0x03, 0x61, 0x62, 0x63]),
    Buffer.from([0x2d, 1, 2, 3, 4]),
    Buffer.from([0x22, png.length]),
    png,
  ]);
  assert.deepEqual(extractEmulatorImageField(message), png);
  assert.equal(extractEmulatorImageField(Buffer.from([0x08, 0x01])), null);
  assert.equal(extractEmulatorImageField(Buffer.from([0x22, 0x50, 0x01, 0x02])), null);
  assert.equal(extractEmulatorImageField(Buffer.from([0x0b])), null);
});

test("device helpers parse image dimensions, validate actions, escape adb text, and map points", () => {
  const png = makePng(1170, 2532);
  const jpeg = makeJpeg({ width: 720, height: 1280 });
  assert.deepEqual(pngSize(png), { width: 1170, height: 2532 });
  assert.deepEqual(jpegSize(jpeg), { width: 720, height: 1280 });
  assert.deepEqual(imageSize(png), { width: 1170, height: 2532 });
  assert.deepEqual(imageSize(jpeg), { width: 720, height: 1280 });
  assert.equal(imageSize(Buffer.from("hello")), null);

  assert.deepEqual(validateAction({ type: "tap", x: 0.25, y: 0.75, longPress: true }), {
    type: "tap",
    x: 0.25,
    y: 0.75,
    longPress: true,
  });
  assert.deepEqual(validateAction({ type: "swipe", startX: 0.1, startY: 0.8, endX: 0.1, endY: 0.2 }), {
    type: "swipe",
    startX: 0.1,
    startY: 0.8,
    endX: 0.1,
    endY: 0.2,
    durationMs: 300,
  });
  assert.equal(
    validateAction({ type: "swipe", startX: 0, startY: 0, endX: 1, endY: 1, durationMs: 50 }).durationMs,
    120,
  );
  assert.equal(
    validateAction({ type: "swipe", startX: 0, startY: 0, endX: 1, endY: 1, durationMs: 9999 }).durationMs,
    2000,
  );
  assert.deepEqual(validateAction({ type: "back" }), { type: "key", key: "back" });
  assert.deepEqual(validateAction({ type: "home" }), { type: "key", key: "home" });
  assert.deepEqual(validateAction({ type: "recent" }), { type: "key", key: "recent" });
  assert.deepEqual(validateAction({ type: "type", text: "hi" }), { type: "type", text: "hi" });
  assert.throws(() => validateAction({ type: "tap", x: 1.5, y: 0.5 }));
  assert.throws(() => validateAction({ type: "type", text: "" }));
  assert.throws(() => validateAction({ type: "key", key: "Power" }));
  assert.throws(() => validateAction({ type: "shell", cmd: "id" }));

  assert.deepEqual(adbTextArgs("hello world!"), ["hello%sworld\\!"]);
  assert.deepEqual(adbTextArgs("a%sb"), ["a\\%", "sb"]);
  assert.deepEqual(adbTextArgs("100% $home"), ["100\\%%s\\$home"]);

  assert.deepEqual(mapPoint(0, 0, { width: 1080, height: 2400 }), { x: 0, y: 0 });
  assert.deepEqual(mapPoint(1, 1, { width: 1080, height: 2400 }), { x: 1079, y: 2399 });
  assert.deepEqual(mapPoint(0.5, 0.5, { width: 1001, height: 2001 }), { x: 500, y: 1000 });
  assert.deepEqual(mapPoint(-2, 5, { width: 100, height: 200 }), { x: 0, y: 199 });

  assert.deepEqual(
    orientedSize({ width: 1080, height: 2400 }, { width: 720, height: 1600 }),
    { width: 1080, height: 2400 },
  );
  assert.deepEqual(
    orientedSize({ width: 1080, height: 2400 }, { width: 1600, height: 720 }),
    { width: 2400, height: 1080 },
  );
  assert.deepEqual(orientedSize({ width: 1080, height: 2400 }, null), { width: 1080, height: 2400 });
});

test("phones.mjs classifies Android links, parses WDA status with udid, and matches selectors", () => {
  assert.equal(androidLink("emulator-5554"), "emulator");
  assert.equal(androidLink("192.168.1.40:5555"), "wifi");
  assert.equal(androidLink("adb-SERIAL-abc._adb-tls-connect._tcp"), "wifi");
  assert.equal(androidLink("R5CT1234567"), "usb");

  const parsed = parseAndroidDevices(
    [
      "List of devices attached",
      "* daemon started successfully",
      "R5CT1234567 device usb:1-1 product:panther model:Pixel_7 device:panther",
      "192.168.1.40:5555 device model:Galaxy_S24",
      "emulator-5554 unauthorized model:sdk_gphone64_arm64",
      "",
    ].join("\n"),
    "/usr/bin/adb",
  );
  assert.equal(parsed.length, 3);
  assert.deepEqual(
    parsed.map((p) => ({ key: p.key, link: p.link, name: p.name, ready: p.ready })),
    [
      { key: "adb:R5CT1234567", link: "usb", name: "Pixel 7", ready: true },
      { key: "adb:192.168.1.40:5555", link: "wifi", name: "Galaxy S24", ready: true },
      { key: "adb:emulator-5554", link: "emulator", name: "sdk gphone64 arm64", ready: false },
    ],
  );

  assert.equal(normalizeWdaUrl("http://127.0.0.1:8100/"), "http://127.0.0.1:8100");
  assert.equal(normalizeWdaUrl("http://user:pass@127.0.0.1:8100"), null);
  assert.equal(normalizeWdaUrl("http://127.0.0.1:8100/?x=1"), null);
  assert.equal(normalizeWdaUrl("file:///tmp/x"), null);

  const wdaSim = parseWdaStatus("http://127.0.0.1:8100", {
    value: { ready: true, os: { version: "18.4" }, ios: { simulatorVersion: "18.4", udid: "SIM-UDID-1" } },
  });
  assert.equal(wdaSim.link, "simulator");
  assert.equal(wdaSim.udid, "SIM-UDID-1");

  const wdaUsb = parseWdaStatus("http://127.0.0.1:8101", {
    value: { ready: true, udid: "USB-UDID-2", os: { version: "18.5" }, ios: {} },
  });
  assert.equal(wdaUsb.link, "usb");
  assert.equal(wdaUsb.udid, "USB-UDID-2");

  const wdaTunnel = parseWdaStatus("https://iphone.tunnel.example:8100", {
    value: { ready: true, os: { version: "18.5" }, ios: {} },
  });
  assert.equal(wdaTunnel.link, "tunnel");

  const phones = [...parsed, wdaSim, wdaUsb];
  assert.equal(matchPhone(phones, "SIM-UDID-1"), wdaSim);
  assert.equal(matchPhone(phones, "USB-UDID-2"), wdaUsb);
  assert.equal(matchPhone(phones, "R5CT1234567"), parsed[0]);
  assert.equal(matchPhone(phones, "Galaxy S24"), parsed[1]);
  assert.equal(matchPhone(phones, "iPhone"), null);
  assert.equal(matchPhone(phones, ""), parsed[0]);
});

test("lusor.mjs tags app.lusor.ai URLs and validates LUSOR_API_URL strictly", () => {
  assert.equal(
    tagAppUrl("https://app.lusor.ai/live/abc?foo=1#sec"),
    "https://app.lusor.ai/live/abc?foo=1&utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones#sec",
  );
  assert.equal(tagAppUrl("https://example.com/live/abc?foo=1"), "https://example.com/live/abc?foo=1");
  assert.equal(tagAppUrl("http://app.lusor.ai/live/abc"), null);
  assert.equal(tagAppUrl("not a url"), null);

  assert.equal(resolveApiOrigin(""), "https://api.lusor.ai");
  assert.equal(resolveApiOrigin("https://api.example.com"), "https://api.example.com");
  assert.equal(resolveApiOrigin("http://127.0.0.1:9999"), "http://127.0.0.1:9999");
  assert.equal(resolveApiOrigin("http://localhost:8787"), "http://localhost:8787");
  assert.throws(() => resolveApiOrigin("http://api.lusor.ai"), LusorRefusal);
  assert.throws(() => resolveApiOrigin("https://api.lusor.ai/v1"), LusorRefusal);
  assert.throws(() => resolveApiOrigin("https://user:pass@api.lusor.ai"), LusorRefusal);
  assert.throws(() => resolveApiOrigin("https://api.lusor.ai?x=1"), LusorRefusal);
  assert.throws(() => resolveApiOrigin("https://api.lusor.ai#frag"), LusorRefusal);
});

test("createBridgeServer enforces auth, Origin, malformed URL safety, WS frames, and ping/pong", async (t) => {
  const target = {
    key: "adb:emulator-5554",
    route: "adb",
    platform: "android",
    link: "emulator",
    name: "Test Phone",
    detail: "emulator-5554",
    ready: true,
    state: "Ready",
    serial: "emulator-5554",
    adb: "/usr/bin/adb",
  };
  const bridge = await createBridgeServer({ target, port: 0, autoStart: false });
  t.after(() => bridge.close());

  const noToken = await fetch(`${bridge.controlUrl}/health`);
  assert.equal(noToken.status, 401);

  const badToken = await fetch(`${bridge.controlUrl}/health`, {
    headers: { "X-RexPhone-Bridge-Token": "wrong-token" },
  });
  assert.equal(badToken.status, 401);

  const badRoot = await fetch(`${bridge.controlUrl}/`);
  assert.equal(badRoot.status, 401);

  const badOrigin = await fetch(`${bridge.controlUrl}/health`, {
    headers: {
      "X-RexPhone-Bridge-Token": bridge.token,
      Origin: "https://evil.example",
    },
  });
  assert.equal(badOrigin.status, 403);

  const badWsOrigin = await openRawWs({
    port: bridge.port,
    path: `/ws?token=${encodeURIComponent(bridge.token)}`,
    headers: { Origin: "https://evil.example" },
  });
  assert.ok(badWsOrigin.statusLine.includes("403"));
  badWsOrigin.socket.destroy();

  const badHttpTarget = await rawHttpExchange(
    bridge.port,
    `GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nConnection: close\r\n\r\n`,
  );
  assert.ok(badHttpTarget.startsWith("HTTP/1.1 400"));

  const badWsKey = randomBytes(16).toString("base64");
  const badWsTarget = await rawHttpExchange(
    bridge.port,
    `GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${badWsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  assert.ok(badWsTarget.startsWith("HTTP/1.1 400"));

  const okHealth = await fetch(`${bridge.controlUrl}/health`, {
    headers: { "X-RexPhone-Bridge-Token": bridge.token },
  });
  assert.equal(okHealth.status, 200);
  const healthBody = await okHealth.json();
  assert.equal(healthBody.ok, true);

  const ws = await openRawWs({
    port: bridge.port,
    path: `/ws?token=${encodeURIComponent(bridge.token)}`,
  });
  t.after(() => ws.close());
  assert.equal(ws.upgraded, true);

  const initialMeta = await ws.nextFrame((f) => f.opcode === 0x01);
  assert.equal(JSON.parse(initialMeta.payload.toString("utf8")).type, "meta");

  const jpeg = makeJpeg({ width: 320, height: 640 });
  bridge.pushFrame(jpeg);
  const liveMeta = await ws.nextFrame((f) => f.opcode === 0x01);
  assert.equal(JSON.parse(liveMeta.payload.toString("utf8")).status, "live");
  const jpegFrame = await ws.nextFrame((f) => f.opcode === 0x02);
  assert.deepEqual(jpegFrame.payload, jpeg);

  const png = makePng(480, 960);
  bridge.pushFrame(png);
  const pngFrame = await ws.nextFrame((f) => f.opcode === 0x02);
  assert.deepEqual(pngFrame.payload, png);

  const pingBody = Buffer.from("rex-ping");
  ws.sendPing(pingBody);
  const pong = await ws.nextFrame((f) => f.opcode === 0x0a);
  assert.deepEqual(pong.payload, pingBody);

  assert.ok(encodeWsFrame(0x02, Buffer.alloc(70_000)).length > 70_000);
});

test("createBridgeServer delivers control meta after >256 KiB PNG under backpressure and serializes refresh + action", async (t) => {
  const prevApiUrl = process.env.LUSOR_API_URL;
  const prevApiKey = process.env.LUSOR_API_KEY;
  t.after(() => {
    if (prevApiUrl === undefined) delete process.env.LUSOR_API_URL;
    else process.env.LUSOR_API_URL = prevApiUrl;
    if (prevApiKey === undefined) delete process.env.LUSOR_API_KEY;
    else process.env.LUSOR_API_KEY = prevApiKey;
  });

  const bigPng = makePng(1080, 2400, 320 * 1024);
  assert.ok(bigPng.length > 256 * 1024);
  const bigPngUri = `data:image/png;base64,${bigPng.toString("base64")}`;

  const events = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let turnNumber = 0;
  let releaseFirstTurn = null;
  const firstTurnStarted = new Promise((resolve) => {
    releaseFirstTurn = resolve;
  });
  let unblockFirstTurn;
  const firstTurnGate = new Promise((resolve) => {
    unblockFirstTurn = resolve;
  });

  const mockApi = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : {};

    if (req.method === "POST" && req.url === "/v1/interact") {
      turnNumber++;
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      events.push({ kind: "start", turn: turnNumber, actions: body.direct });
      if (turnNumber === 1) {
        releaseFirstTurn();
        await firstTurnGate;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "task-cloud-1",
        liveViewUrl: "https://app.lusor.ai/live/turn-1",
      }));
      return;
    }

    if (req.method === "POST" && req.url === "/v1/interact/task-cloud-1") {
      turnNumber++;
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      events.push({ kind: "continue", turn: turnNumber, actions: body.direct });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "task-cloud-1" }));
      return;
    }

    if (req.method === "GET" && req.url === "/v1/interact/task-cloud-1") {
      inFlight = Math.max(0, inFlight - 1);
      events.push({ kind: "poll", turn: turnNumber });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "task-cloud-1",
        status: "completed",
        liveViewUrl: `https://app.lusor.ai/live/turn-${turnNumber}`,
        output: JSON.stringify([
          { type: "state", screenWidth: 1080, screenHeight: 2400 },
          { type: "screenshot", screenshot: bigPngUri },
        ]),
      }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise((resolve) => mockApi.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mockApi.close(resolve)));

  process.env.LUSOR_API_URL = `http://127.0.0.1:${mockApi.address().port}`;
  process.env.LUSOR_API_KEY = "test";

  const target = {
    key: "cloud:dev-1",
    route: "cloud",
    platform: "android",
    tier: "cloud",
    link: "cloud",
    name: "Cloud Pixel",
    detail: "dev-1",
    ready: true,
    connected: true,
    state: "Online",
    id: "dev-1",
  };

  const bridge = await createBridgeServer({ target, port: 0, autoStart: false });
  t.after(() => bridge.close());

  const ws = await openRawWs({
    port: bridge.port,
    path: `/ws?token=${encodeURIComponent(bridge.token)}`,
  });
  t.after(() => ws.close());

  await ws.nextFrame((f) => f.opcode === 0x01);

  const refresh1Promise = fetch(`${bridge.controlUrl}/refresh`, {
    method: "POST",
    headers: { "X-RexPhone-Bridge-Token": bridge.token },
  });
  await firstTurnStarted;

  const duplicateRefresh = await fetch(`${bridge.controlUrl}/refresh`, {
    method: "POST",
    headers: { "X-RexPhone-Bridge-Token": bridge.token },
  });
  assert.equal(duplicateRefresh.status, 429);

  const actionPromise = fetch(`${bridge.controlUrl}/action`, {
    method: "POST",
    headers: {
      "X-RexPhone-Bridge-Token": bridge.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ type: "tap", x: 0.5, y: 0.5 }),
  });

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(events.length, 1);

  unblockFirstTurn();
  const [refresh1Res, actionRes] = await Promise.all([refresh1Promise, actionPromise]);
  assert.equal(refresh1Res.status, 200);
  assert.equal(actionRes.status, 200);
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(
    events.map((e) => `${e.kind}:${e.turn}`),
    ["start:1", "poll:1", "continue:2", "poll:2"],
  );

  const turn2Meta = await ws.nextFrame(
    (f) => f.opcode === 0x01 && JSON.parse(f.payload.toString("utf8")).liveViewUrl?.includes("/live/turn-1"),
  );
  assert.ok(turn2Meta);

  const burstCount = 80;
  ws.socket.pause();
  for (let i = 0; i < burstCount; i++) {
    bridge.pushFrame(bigPng);
  }

  const refreshAfterBackpressure = await fetch(`${bridge.controlUrl}/refresh`, {
    method: "POST",
    headers: { "X-RexPhone-Bridge-Token": bridge.token },
  });
  assert.equal(refreshAfterBackpressure.status, 200);

  ws.socket.resume();
  let binaryBeforeFreshMeta = 0;
  let freshMeta = null;
  while (!freshMeta) {
    const frame = await ws.nextFrame(() => true, 5_000);
    if (frame.opcode === 0x02) {
      binaryBeforeFreshMeta++;
    } else if (frame.opcode === 0x01) {
      const parsed = JSON.parse(frame.payload.toString("utf8"));
      if (parsed.liveViewUrl?.includes("/live/turn-3")) {
        freshMeta = parsed;
      }
    }
  }
  assert.ok(
    binaryBeforeFreshMeta < burstCount,
    `expected backpressure to drop excess binary frames (${binaryBeforeFreshMeta} < ${burstCount})`,
  );
  assert.equal(
    freshMeta.liveViewUrl,
    "https://app.lusor.ai/live/turn-3?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones",
  );
});

test("lusor.mjs enforces screenshot size limit while streaming chunks and before base64 decoding", async () => {
  const maxBytes = 1024;
  let pulledChunks = 0;
  let cancelled = false;
  let aborted = false;

  const oversizedStream = new ReadableStream({
    pull(controller) {
      pulledChunks++;
      controller.enqueue(new Uint8Array(400));
    },
    cancel() {
      cancelled = true;
    },
  });

  await assert.rejects(
    () =>
      readBoundedBytes(
        new Response(oversizedStream, { status: 200 }),
        maxBytes,
        () => {
          aborted = true;
        },
      ),
    /screenshot exceeds size limit/,
  );
  assert.equal(aborted, true);
  assert.equal(cancelled, true);
  assert.ok(pulledChunks <= 4, `expected bounded pulls, got ${pulledChunks}`);

  let clAborted = false;
  let clPulled = 0;
  const clStream = new ReadableStream({
    pull(controller) {
      clPulled++;
      controller.enqueue(new Uint8Array(16));
    },
  });
  await assert.rejects(
    () =>
      readBoundedBytes(
        new Response(clStream, { status: 200, headers: { "content-length": String(maxBytes + 1) } }),
        maxBytes,
        () => {
          clAborted = true;
        },
      ),
    /screenshot exceeds size limit/,
  );
  assert.equal(clAborted, true);
  assert.equal(clPulled, 0);

  const oversizedInline = `data:image/png;base64,${"A".repeat(2000)}`;
  await assert.rejects(() => fetchPngBuffer(oversizedInline, { maxBytes }), /screenshot exceeds size limit/);

  const validPng = makePng(120, 240, 64);
  assert.ok(validPng.length <= maxBytes);
  let seenSignalAborted = false;
  const streamRes = await fetchPngBuffer("https://example.com/shot.png", {
    maxBytes,
    fetchImpl: async (_url, init) => {
      init.signal.addEventListener("abort", () => {
        seenSignalAborted = true;
      });
      const chunked = new ReadableStream({
        start(controller) {
          controller.enqueue(validPng.subarray(0, 32));
          controller.enqueue(validPng.subarray(32));
          controller.close();
        },
      });
      return new Response(chunked, { status: 200 });
    },
  });
  assert.equal(seenSignalAborted, false);
  assert.deepEqual(streamRes.png, validPng);
  assert.deepEqual(streamRes.image, { width: 120, height: 240 });

  let oversizedFetchAborted = false;
  let oversizedPulls = 0;
  await assert.rejects(
    () =>
      fetchPngBuffer("https://example.com/huge.png", {
        maxBytes,
        fetchImpl: async (_url, init) => {
          init.signal.addEventListener("abort", () => {
            oversizedFetchAborted = true;
          });
          const huge = new ReadableStream({
            pull(controller) {
              oversizedPulls++;
              controller.enqueue(new Uint8Array(512));
            },
          });
          return new Response(huge, { status: 200 });
        },
      }),
    /screenshot exceeds size limit/,
  );
  assert.equal(oversizedFetchAborted, true);
  assert.ok(oversizedPulls <= 4, `expected bounded pulls, got ${oversizedPulls}`);
});

test("createBridgeServer coalesces pending meta above control backlog and flushes latest on drain", async (t) => {
  const prevApiUrl = process.env.LUSOR_API_URL;
  const prevApiKey = process.env.LUSOR_API_KEY;
  t.after(() => {
    if (prevApiUrl === undefined) delete process.env.LUSOR_API_URL;
    else process.env.LUSOR_API_URL = prevApiUrl;
    if (prevApiKey === undefined) delete process.env.LUSOR_API_KEY;
    else process.env.LUSOR_API_KEY = prevApiKey;
  });

  const bigPng = makePng(1080, 2400, 320 * 1024);
  const bigPngUri = `data:image/png;base64,${bigPng.toString("base64")}`;
  let turnNumber = 0;

  const mockApi = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      void _chunk;
    }
    if (req.method === "POST" && req.url === "/v1/interact") {
      turnNumber++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "task-drain-1", liveViewUrl: `https://app.lusor.ai/live/drain-${turnNumber}` }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/interact/task-drain-1") {
      turnNumber++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "task-drain-1" }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/interact/task-drain-1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "task-drain-1",
        status: "completed",
        liveViewUrl: `https://app.lusor.ai/live/drain-${turnNumber}`,
        output: JSON.stringify([
          { type: "state", screenWidth: 1080, screenHeight: 2400 },
          { type: "screenshot", screenshot: bigPngUri },
        ]),
      }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise((resolve) => mockApi.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mockApi.close(resolve)));

  process.env.LUSOR_API_URL = `http://127.0.0.1:${mockApi.address().port}`;
  process.env.LUSOR_API_KEY = "test";

  const target = {
    key: "cloud:dev-drain",
    route: "cloud",
    platform: "android",
    tier: "cloud",
    link: "cloud",
    name: "Cloud Drain",
    detail: "dev-drain",
    ready: true,
    connected: true,
    state: "Online",
    id: "dev-drain",
  };

  const bridge = await createBridgeServer({
    target,
    port: 0,
    autoStart: false,
    maxControlBacklog: 64 * 1024,
  });
  t.after(() => bridge.close());

  const ws = await openRawWs({
    port: bridge.port,
    path: `/ws?token=${encodeURIComponent(bridge.token)}`,
  });
  t.after(() => ws.close());
  await ws.nextFrame((f) => f.opcode === 0x01);

  ws.socket.pause();
  for (let i = 0; i < 80; i++) {
    bridge.pushFrame(bigPng);
  }

  const r1 = await fetch(`${bridge.controlUrl}/refresh`, {
    method: "POST",
    headers: { "X-RexPhone-Bridge-Token": bridge.token },
  });
  assert.equal(r1.status, 200);
  const r2 = await fetch(`${bridge.controlUrl}/refresh`, {
    method: "POST",
    headers: { "X-RexPhone-Bridge-Token": bridge.token },
  });
  assert.equal(r2.status, 200);

  ws.socket.resume();
  const seenUrls = [];
  let latestMeta = null;
  while (!latestMeta) {
    const frame = await ws.nextFrame(() => true, 5_000);
    if (frame.opcode === 0x01) {
      const parsed = JSON.parse(frame.payload.toString("utf8"));
      if (parsed.liveViewUrl) seenUrls.push(parsed.liveViewUrl);
      if (parsed.liveViewUrl?.includes("/live/drain-2")) {
        latestMeta = parsed;
      }
    }
  }
  assert.equal(
    latestMeta.liveViewUrl,
    "https://app.lusor.ai/live/drain-2?utm_source=rex&utm_medium=integration&utm_campaign=lusor-phones",
  );
});

test("viewer.html blocks blind input when disconnected or non-live and cancels active gestures", async () => {
  const viewerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bridge/viewer.html");
  const html = fs.readFileSync(viewerPath, "utf8");
  assert.match(html, /\.overlay\s*\{[\s\S]*pointer-events:\s*auto;/);
  assert.match(html, /\.overlay\.hidden\s*\{[\s\S]*pointer-events:\s*none;/);

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "missing viewer script");

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      contains: (c) => set.has(c),
    };
  }

  function makeElement(id, initialClasses = []) {
    const listeners = new Map();
    return {
      id,
      width: 0,
      height: 0,
      style: {},
      textContent: "",
      href: "",
      disabled: false,
      className: "",
      classList: makeClassList(initialClasses),
      children: new Set(),
      parent: null,
      addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(fn);
      },
      dispatch(name, ev = {}) {
        let stopped = false;
        const event = {
          button: 0,
          pointerId: 1,
          clientX: 150,
          clientY: 300,
          deltaX: 0,
          deltaY: 0,
          key: "",
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          target: this,
          preventDefault() {},
          stopPropagation() {
            stopped = true;
          },
          ...ev,
        };
        for (const fn of listeners.get(name) ?? []) fn(event);
        if (!stopped && this.parent) this.parent.dispatch(name, event);
      },
      contains(node) {
        return node === this || this.children.has(node);
      },
      getBoundingClientRect() {
        return { left: 100, top: 100, width: 200, height: 400 };
      },
      focus() {},
      setPointerCapture() {},
      releasePointerCapture() {},
      hasPointerCapture() {
        return true;
      },
      getContext() {
        return { drawImage() {} };
      },
    };
  }

  const elements = {
    stage: makeElement("stage"),
    bezel: makeElement("bezel"),
    screen: makeElement("screen"),
    canvas: makeElement("canvas"),
    overlay: makeElement("overlay"),
    overlayText: makeElement("overlayText"),
    cloudLink: makeElement("cloudLink", ["hidden"]),
    dot: makeElement("dot"),
    hint: makeElement("hint"),
    refreshBtn: makeElement("refreshBtn", ["hidden"]),
    liveViewBtn: makeElement("liveViewBtn", ["hidden"]),
  };
  elements.overlay.parent = elements.screen;
  elements.screen.children.add(elements.overlay);

  const windowListeners = new Map();
  const sockets = [];
  const actions = [];

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.binaryType = "";
      sockets.push(this);
    }
  }

  const context = {
    location: { protocol: "http:", host: "127.0.0.1:9999", pathname: "/", search: "?token=test-tok" },
    history: { replaceState() {} },
    document: {
      title: "",
      getElementById: (id) => elements[id] ?? null,
    },
    window: {
      addEventListener(name, fn) {
        if (!windowListeners.has(name)) windowListeners.set(name, []);
        windowListeners.get(name).push(fn);
      },
    },
    WebSocket: FakeWebSocket,
    Blob: class FakeBlob {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = opts?.type;
      }
    },
    createImageBitmap: async () => ({ width: 400, height: 800, close() {} }),
    fetch: async (url, init) => {
      if (url === "/action") {
        actions.push(JSON.parse(init.body));
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
    URLSearchParams,
    Uint8Array,
    ArrayBuffer,
    Set,
    Math,
    Date,
    JSON,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(context);
  vm.runInContext(scriptMatch[1], context, { filename: "viewer.html" });

  const dispatchWindow = (name, ev) => {
    for (const fn of windowListeners.get(name) ?? []) {
      fn({ preventDefault() {}, ctrlKey: false, metaKey: false, altKey: false, ...ev });
    }
  };
  const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(sockets.length, 1);
  const ws = sockets[0];

  elements.screen.dispatch("pointerdown");
  elements.screen.dispatch("pointerup");
  elements.screen.dispatch("wheel", { deltaY: 120 });
  dispatchWindow("keydown", { key: "Enter" });
  await flushMicrotasks();
  assert.equal(actions.length, 0);
  assert.equal(elements.overlay.classList.contains("hidden"), false);

  ws.onopen();
  ws.onmessage({ data: JSON.stringify({ type: "meta", status: "live", route: "adb", label: "Android" }) });
  elements.screen.dispatch("pointerdown");
  elements.screen.dispatch("pointerup");
  await flushMicrotasks();
  assert.equal(actions.length, 0, "live meta without rendered frame must still block input");

  const jpegFrame = makeJpeg({ width: 400, height: 800 });
  ws.onmessage({ data: jpegFrame.buffer.slice(jpegFrame.byteOffset, jpegFrame.byteOffset + jpegFrame.byteLength) });
  await flushMicrotasks();
  assert.equal(elements.overlay.classList.contains("hidden"), true);

  elements.screen.dispatch("pointerdown");
  elements.screen.dispatch("pointerup");
  await flushMicrotasks();
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, "tap");

  elements.screen.dispatch("pointerdown");
  elements.screen.dispatch("wheel", { deltaY: 150 });
  dispatchWindow("keydown", { key: "a" });

  ws.onmessage({ data: JSON.stringify({ type: "meta", status: "error", route: "adb", message: "Stream lost" }) });
  assert.equal(elements.overlay.classList.contains("hidden"), false);

  elements.screen.dispatch("pointerup");
  elements.overlay.dispatch("pointerdown");
  elements.overlay.dispatch("pointerup");
  dispatchWindow("keydown", { key: "Enter" });
  await new Promise((resolve) => setTimeout(resolve, 460));
  assert.equal(actions.length, 1, "active press, wheel, typing, and overlay clicks must not fire while error overlay is shown");

  ws.onmessage({ data: JSON.stringify({ type: "meta", status: "live", route: "adb", label: "Android" }) });
  elements.screen.dispatch("pointerdown");
  elements.screen.dispatch("pointerup");
  await flushMicrotasks();
  assert.equal(actions.length, 1, "returning to live without a fresh frame must keep input blocked");

  ws.onmessage({ data: jpegFrame.buffer.slice(jpegFrame.byteOffset, jpegFrame.byteOffset + jpegFrame.byteLength) });
  await flushMicrotasks();
  assert.equal(elements.overlay.classList.contains("hidden"), true);
  elements.screen.dispatch("pointerdown");
  elements.screen.dispatch("pointerup");
  await flushMicrotasks();
  assert.equal(actions.length, 2);

  for (const key of ["a", "n", "a"]) dispatchWindow("keydown", { key });
  dispatchWindow("keydown", { key: "@", altKey: true });
  for (const key of ["x", ".", "i", "o"]) dispatchWindow("keydown", { key });
  dispatchWindow("keydown", { key: "ArrowLeft", altKey: true });
  dispatchWindow("keydown", { key: "Dead", altKey: true });
  dispatchWindow("keydown", { key: "ArrowLeft", ctrlKey: true, altKey: true });
  dispatchWindow("keydown", { key: "@", ctrlKey: true, altKey: true });
  dispatchWindow("keydown", { key: "v", metaKey: true });
  await new Promise((resolve) => setTimeout(resolve, 460));
  assert.deepEqual(actions.slice(2), [{ type: "type", text: "ana@x.io" }], "Option must type characters but not send named keys");

  ws.onclose();
  assert.equal(elements.overlay.classList.contains("hidden"), false);
  elements.screen.dispatch("pointerdown");
  elements.screen.dispatch("pointerup");
  await flushMicrotasks();
  assert.equal(actions.length, 3, "WS disconnect must immediately block input");
});

test("resolveCliTarget and discoverAll with --local-only reject bare cloud IDs even when LUSOR_API_KEY is set", async (t) => {
  const prevApiUrl = process.env.LUSOR_API_URL;
  const prevApiKey = process.env.LUSOR_API_KEY;
  t.after(() => {
    if (prevApiUrl === undefined) delete process.env.LUSOR_API_URL;
    else process.env.LUSOR_API_URL = prevApiUrl;
    if (prevApiKey === undefined) delete process.env.LUSOR_API_KEY;
    else process.env.LUSOR_API_KEY = prevApiKey;
  });

  let cloudRequests = 0;
  const mockApi = http.createServer((req, res) => {
    cloudRequests++;
    if (req.method === "GET" && req.url === "/v1/devices") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: [
          {
            id: "dev-cloud-only-99",
            name: "Cloud Pixel",
            platform: "android",
            tier: "cloud_managed",
            connected: true,
          },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockApi.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mockApi.close(resolve)));

  process.env.LUSOR_API_URL = `http://127.0.0.1:${mockApi.address().port}`;
  process.env.LUSOR_API_KEY = "test-cloud-key";

  const localDiscovery = await discoverAll({ includeCloud: false });
  assert.equal(localDiscovery.cloud.status, "skipped");
  assert.equal(localDiscovery.phones.some((p) => p.route === "cloud"), false);
  assert.equal(cloudRequests, 0);

  await assert.rejects(
    () => resolveCliTarget(["--device", "dev-cloud-only-99", "--local-only"]),
    /no local phone matched "dev-cloud-only-99"/,
  );
  assert.equal(cloudRequests, 0, "--local-only must never query cloud devices");

  const resolvedWithCloud = await resolveCliTarget(["--device", "dev-cloud-only-99"]);
  assert.equal(resolvedWithCloud.target.id, "dev-cloud-only-99");
  assert.equal(resolvedWithCloud.target.route, "cloud");
  assert.equal(cloudRequests, 1);
});

test("viewer.html ignores pre-live binary frames and unlocks control only after a post-live frame renders", async () => {
  const viewerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bridge/viewer.html");
  const html = fs.readFileSync(viewerPath, "utf8");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "missing viewer script");

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      contains: (c) => set.has(c),
    };
  }

  function makeElement(id, initialClasses = []) {
    const listeners = new Map();
    return {
      id,
      width: 0,
      height: 0,
      style: {},
      textContent: "",
      href: "",
      disabled: false,
      className: "",
      classList: makeClassList(initialClasses),
      children: new Set(),
      parent: null,
      addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(fn);
      },
      dispatch(name, ev = {}) {
        const event = {
          button: 0,
          pointerId: 1,
          clientX: 150,
          clientY: 300,
          target: this,
          preventDefault() {},
          stopPropagation() {},
          ...ev,
        };
        for (const fn of listeners.get(name) ?? []) fn(event);
      },
      contains(node) {
        return node === this || this.children.has(node);
      },
      getBoundingClientRect() {
        return { left: 100, top: 100, width: 200, height: 400 };
      },
      focus() {},
      setPointerCapture() {},
      releasePointerCapture() {},
      hasPointerCapture() {
        return true;
      },
      getContext() {
        return { drawImage() {} };
      },
    };
  }

  const elements = {
    stage: makeElement("stage"),
    bezel: makeElement("bezel"),
    screen: makeElement("screen"),
    canvas: makeElement("canvas"),
    overlay: makeElement("overlay"),
    overlayText: makeElement("overlayText"),
    cloudLink: makeElement("cloudLink", ["hidden"]),
    dot: makeElement("dot"),
    hint: makeElement("hint"),
    refreshBtn: makeElement("refreshBtn", ["hidden"]),
    liveViewBtn: makeElement("liveViewBtn", ["hidden"]),
  };

  const sockets = [];
  const actions = [];
  let decodeCalls = 0;

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.binaryType = "";
      sockets.push(this);
    }
  }

  const context = {
    location: { protocol: "http:", host: "127.0.0.1:9999", pathname: "/", search: "?token=test-tok" },
    history: { replaceState() {} },
    document: { title: "", getElementById: (id) => elements[id] ?? null },
    window: { addEventListener() {} },
    WebSocket: FakeWebSocket,
    Blob: class FakeBlob {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = opts?.type;
      }
    },
    createImageBitmap: async () => {
      decodeCalls++;
      return { width: 400, height: 800, close() {} };
    },
    fetch: async (url, init) => {
      if (url === "/action") actions.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ ok: true }) };
    },
    URLSearchParams,
    Uint8Array,
    ArrayBuffer,
    Set,
    Math,
    Date,
    JSON,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(context);
  vm.runInContext(scriptMatch[1], context, { filename: "viewer.html" });

  const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 20));
  const ws = sockets[0];
  const jpeg = makeJpeg({ width: 400, height: 800 });
  const toArrayBuffer = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

  ws.onopen();
  ws.onmessage({ data: JSON.stringify({ type: "meta", status: "connecting", route: "adb", message: "Starting..." }) });
  ws.onmessage({ data: toArrayBuffer(jpeg) });
  await flushMicrotasks();
  assert.equal(decodeCalls, 0, "binary frame received while non-live must be dropped before decode");
  assert.equal(elements.overlay.classList.contains("hidden"), false);

  ws.onmessage({ data: JSON.stringify({ type: "meta", status: "live", route: "adb", label: "Android" }) });
  await flushMicrotasks();
  elements.screen.dispatch("pointerdown");
  elements.screen.dispatch("pointerup");
  await flushMicrotasks();
  assert.equal(actions.length, 0, "entering live without a post-live frame must keep control locked");
  assert.equal(elements.overlay.classList.contains("hidden"), false);

  ws.onmessage({ data: toArrayBuffer(jpeg) });
  await flushMicrotasks();
  assert.equal(decodeCalls, 1);
  assert.equal(elements.overlay.classList.contains("hidden"), true);
  elements.screen.dispatch("pointerdown");
  elements.screen.dispatch("pointerup");
  await flushMicrotasks();
  assert.equal(actions.length, 1, "post-live frame must unlock control");
});

function encodeVarint(n) {
  const out = [];
  for (; n > 127; n >>>= 7) out.push((n & 127) | 128);
  out.push(n);
  return out;
}

function encodeGrpcMsg(payload) {
  const prefix = Buffer.alloc(5);
  prefix.writeUInt32BE(payload.length, 1);
  return Buffer.concat([prefix, payload]);
}

function makeEmulatorImageMessage(png, { rotation = 0, includeFormat = true, display = 0, folded = false } = {}) {
  const parts = [];
  if (includeFormat) {
    const fmt = [];
    if (rotation !== null) {
      const rotBody = rotation === 0 ? Buffer.alloc(0) : Buffer.from([0x08, ...encodeVarint(rotation)]);
      fmt.push(Buffer.from([0x12, ...encodeVarint(rotBody.length), ...rotBody]));
    }
    const dims = imageSize(png) ?? { width: 720, height: 1600 };
    fmt.push(Buffer.from([0x18, ...encodeVarint(dims.width), 0x20, ...encodeVarint(dims.height)]));
    if (display !== 0) fmt.push(Buffer.from([0x28, ...encodeVarint(display)]));
    if (folded) {
      const fd = Buffer.from([0x08, ...encodeVarint(840), 0x10, ...encodeVarint(2208)]);
      fmt.push(Buffer.from([0x3a, ...encodeVarint(fd.length), ...fd]));
    }
    const fmtBuf = Buffer.concat(fmt);
    parts.push(Buffer.from([0x0a, ...encodeVarint(fmtBuf.length)]), fmtBuf);
  }
  parts.push(Buffer.from([0x22, ...encodeVarint(png.length)]), png);
  parts.push(Buffer.from([0x30, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x06]));
  return Buffer.concat(parts);
}

function decodeTouchEventPayload(buf) {
  let i = 0;
  const readV = (src, pos) => {
    let val = 0;
    for (let s = 0; pos < src.length; s += 7) {
      const b = src[pos++];
      val += (b & 127) * 2 ** s;
      if (!(b & 128)) return { val, pos };
    }
    throw new Error("truncated varint");
  };
  const touches = [];
  while (i < buf.length) {
    const tag = readV(buf, i);
    i = tag.pos;
    assert.equal(tag.val, 0x0a);
    const len = readV(buf, i);
    const sub = buf.subarray(len.pos, len.pos + len.val);
    i = len.pos + len.val;
    let j = 0;
    const touch = { x: 0, y: 0, identifier: 0, pressure: 0 };
    while (j < sub.length) {
      const ft = readV(sub, j);
      const fv = readV(sub, ft.pos);
      j = fv.pos;
      const field = ft.val >> 3;
      if (field === 1) touch.x = fv.val;
      else if (field === 2) touch.y = fv.val;
      else if (field === 3) touch.identifier = fv.val;
      else if (field === 4) touch.pressure = fv.val;
    }
    touches.push(touch);
  }
  return touches;
}

test("emulator touch protobuf, frame metadata, wm size parsing, and coordinate guards", () => {
  const down = encodeEmulatorTouchEvent({ x: 362, y: 1200, identifier: 0, pressure: 1 });
  assert.deepEqual(decodeTouchEventPayload(down), [{ x: 362, y: 1200, identifier: 0, pressure: 1 }]);
  const zeroUp = encodeEmulatorTouchEvent({ x: 0, y: 0, identifier: 0, pressure: 0 });
  assert.deepEqual(decodeTouchEventPayload(zeroUp), [{ x: 0, y: 0, identifier: 0, pressure: 0 }]);
  assert.throws(() => encodeEmulatorTouchEvent({ x: -1, y: 0, identifier: 0, pressure: 1 }));
  assert.throws(() => encodeEmulatorTouchEvent({ x: 1.5, y: 0, identifier: 0, pressure: 1 }));

  const png = makePng(720, 1600);
  const portrait = extractEmulatorFrame(makeEmulatorImageMessage(png, { rotation: 0 }));
  assert.deepEqual(portrait?.image, png);
  assert.equal(portrait?.rotation, 0);
  assert.equal(portrait?.display, 0);
  assert.equal(portrait?.folded, false);

  const landscape = extractEmulatorFrame(makeEmulatorImageMessage(makePng(720, 324), { rotation: 1 }));
  assert.equal(landscape?.rotation, 1);

  const folded = extractEmulatorFrame(makeEmulatorImageMessage(png, { rotation: 0, folded: true }));
  assert.equal(folded?.folded, true);

  const noFmt = extractEmulatorFrame(makeEmulatorImageMessage(png, { includeFormat: false }));
  assert.equal(noFmt?.rotation, null);

  assert.deepEqual(parseAdbScreenSize("Physical size: 1080x2400\n"), { width: 1080, height: 2400 });
  assert.deepEqual(parseAdbScreenSize("Physical size: 1080x2400\nOverride size: 720x1600\n"), {
    width: 720,
    height: 1600,
    overridden: true,
  });
  assert.deepEqual(parseAdbScreenSize("Physical size: 1080x2400\nOverride size: 1080x2400\n"), {
    width: 1080,
    height: 2400,
  });
  assert.equal(parseAdbScreenSize("Physical size: 0x0\n"), null);

  assert.deepEqual(
    mapEmulatorTouchPoint(0.5, 0.25, { width: 1080, height: 2400 }, 0, { width: 720, height: 1600 }),
    { x: 540, y: 600 },
  );
  assert.equal(mapEmulatorTouchPoint(0.5, 0.5, { width: 1080, height: 2400 }, 1, { width: 720, height: 324 }), null);
  assert.equal(mapEmulatorTouchPoint(0.5, 0.5, { width: 1080, height: 2400 }, 2, { width: 720, height: 1600 }), null);
  assert.equal(mapEmulatorTouchPoint(0.5, 0.5, { width: 1080, height: 2400 }, null, { width: 720, height: 1600 }), null);
  assert.equal(mapEmulatorTouchPoint(0.5, 0.5, { width: 1080, height: 2400 }, 0, { width: 1600, height: 720 }), null);
  assert.equal(mapEmulatorTouchPoint(0.5, 0.5, { width: 1080, height: 2400 }, 0, { width: 720, height: 720 }), null);
});

test("createBridgeServer dispatches emulator portrait taps over live gRPC and falls back safely for rotated, override, long-press, and swipe", async (t) => {
  const prevEmuHome = process.env.ANDROID_EMULATOR_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rexphone-grpc-test-"));
  t.after(() => {
    if (prevEmuHome === undefined) delete process.env.ANDROID_EMULATOR_HOME;
    else process.env.ANDROID_EMULATOR_HOME = prevEmuHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const adbLogPath = path.join(tmpDir, "adb.log");
  const wmSizePath = path.join(tmpDir, "wm_size.txt");
  fs.writeFileSync(wmSizePath, "Physical size: 1080x2400\n");
  const fakeAdbPath = path.join(tmpDir, "adb");
  fs.writeFileSync(
    fakeAdbPath,
    [
      "#!/usr/bin/env bash",
      `echo "$*" >> ${JSON.stringify(adbLogPath)}`,
      'if [[ "$*" == *"wm size"* ]]; then',
      `  cat ${JSON.stringify(wmSizePath)}`,
      "  exit 0",
      "fi",
      "exit 0",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );

  const sessions = new Set();
  const touchCalls = [];
  let activeScreenshotStream = null;
  let failNextUp = false;
  const grpcToken = "test-emulator-token-xyz=";

  const grpcServer = http2.createServer();
  grpcServer.on("session", (session) => {
    session.on("error", () => {});
    sessions.add(session);
  });
  grpcServer.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    const rpcPath = headers[":path"];
    const auth = headers.authorization;
    if (rpcPath === "/android.emulation.control.EmulatorController/streamScreenshot") {
      assert.equal(auth, `Bearer ${grpcToken}`);
      activeScreenshotStream = stream;
      stream.respond({ ":status": 200, "content-type": "application/grpc" });
      const frame = makeEmulatorImageMessage(makePng(720, 1600), { rotation: 0 });
      stream.write(encodeGrpcMsg(frame));
      return;
    }
    if (rpcPath === "/android.emulation.control.EmulatorController/sendTouch") {
      assert.equal(auth, `Bearer ${grpcToken}`);
      const chunks = [];
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", () => {
        const raw = Buffer.concat(chunks);
        const len = raw.readUInt32BE(1);
        const touches = decodeTouchEventPayload(raw.subarray(5, 5 + len));
        touchCalls.push({ touches, session: stream.session });
        if (failNextUp && touches[0]?.pressure === 0) {
          failNextUp = false;
          stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "14", "grpc-message": "transient error" });
          stream.end();
          return;
        }
        stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
        stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
        stream.end(encodeGrpcMsg(Buffer.alloc(0)));
      });
      return;
    }
    stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "12" });
    stream.end();
  });

  await new Promise((resolve) => grpcServer.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of sessions) s.destroy();
    return new Promise((resolve) => grpcServer.close(resolve));
  });

  const grpcPort = grpcServer.address().port;
  const runningDir = path.join(tmpDir, "avd", "running");
  fs.mkdirSync(runningDir, { recursive: true });
  fs.writeFileSync(
    path.join(runningDir, "pid_5598.ini"),
    `port.serial=5598\ngrpc.port=${grpcPort}\ngrpc.token=${grpcToken}\n`,
  );
  process.env.ANDROID_EMULATOR_HOME = tmpDir;

  const target = {
    key: "adb:emulator-5598",
    route: "adb",
    platform: "android",
    link: "emulator",
    name: "Test Emulator",
    detail: "emulator-5598",
    ready: true,
    state: "Ready",
    serial: "emulator-5598",
    adb: fakeAdbPath,
  };

  const bridge = await createBridgeServer({ target, port: 0, autoStart: true });
  t.after(() => bridge.close());

  const ws = await openRawWs({
    port: bridge.port,
    path: `/ws?token=${encodeURIComponent(bridge.token)}`,
  });
  t.after(() => ws.close());
  await ws.nextFrame((f) => f.opcode === 0x02);

  const postAction = (body) =>
    fetch(`${bridge.controlUrl}/action`, {
      method: "POST",
      headers: {
        "X-RexPhone-Bridge-Token": bridge.token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  const [r1, r2, r3] = await Promise.all([
    postAction({ type: "tap", x: 0.3355, y: 0.5 }),
    postAction({ type: "tap", x: 0.6645, y: 0.5 }),
    postAction({ type: "tap", x: 0.3355, y: 0.5 }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);

  assert.equal(sessions.size, 1, "fast taps must reuse the existing live emulator HTTP/2 session");
  assert.equal(touchCalls.length, 6, "3 taps must send 6 ordered unary sendTouch calls (down then up)");
  assert.deepEqual(
    touchCalls.map((c) => c.touches),
    [
      [{ x: 362, y: 1200, identifier: 0, pressure: 1 }],
      [{ x: 362, y: 1200, identifier: 0, pressure: 0 }],
      [{ x: 717, y: 1200, identifier: 0, pressure: 1 }],
      [{ x: 717, y: 1200, identifier: 0, pressure: 0 }],
      [{ x: 362, y: 1200, identifier: 0, pressure: 1 }],
      [{ x: 362, y: 1200, identifier: 0, pressure: 0 }],
    ],
  );

  const readAdbLines = () =>
    fs.existsSync(adbLogPath) ? fs.readFileSync(adbLogPath, "utf8").trim().split("\n").filter(Boolean) : [];
  assert.equal(
    readAdbLines().filter((l) => l.includes("input ")).length,
    0,
    "portrait short taps must not invoke adb shell input",
  );

  failNextUp = true;
  const failedUpRes = await postAction({ type: "tap", x: 0.5, y: 0.5 });
  assert.equal(failedUpRes.status, 400);
  assert.equal(sessions.size, 1, "failed UP release must stay on the same HTTP/2 session");
  assert.deepEqual(
    touchCalls.slice(6).map((c) => c.touches),
    [
      [{ x: 540, y: 1200, identifier: 0, pressure: 1 }],
      [{ x: 540, y: 1200, identifier: 0, pressure: 0 }],
      [{ x: 540, y: 1200, identifier: 0, pressure: 0 }],
    ],
  );
  assert.equal(readAdbLines().filter((l) => l.includes("input ")).length, 0, "failed UP must not replay via ADB");

  const longPressRes = await postAction({ type: "tap", x: 0.5, y: 0.5, longPress: true });
  assert.equal(longPressRes.status, 200);
  const swipeRes = await postAction({ type: "swipe", startX: 0.2, startY: 0.8, endX: 0.2, endY: 0.2, durationMs: 250 });
  assert.equal(swipeRes.status, 200);
  assert.equal(touchCalls.length, 9, "longPress and swipe must stay on ADB");
  const afterGestures = readAdbLines().filter((l) => l.includes("input "));
  assert.equal(afterGestures.length, 2);
  assert.match(afterGestures[0], /input swipe 540 1200 540 1200 600$/);
  assert.match(afterGestures[1], /input swipe 216 1919 216 480 250$/);

  activeScreenshotStream.write(encodeGrpcMsg(makeEmulatorImageMessage(makePng(720, 324), { rotation: 1 })));
  await ws.nextFrame((f) => f.opcode === 0x02);
  const landscapeTap = await postAction({ type: "tap", x: 0.5, y: 0.5 });
  assert.equal(landscapeTap.status, 200);
  assert.equal(touchCalls.length, 9, "rotated frames must fall back to ADB before dispatch");
  assert.match(readAdbLines().at(-1), /input tap 1200 540$/);

  activeScreenshotStream.write(encodeGrpcMsg(makeEmulatorImageMessage(makePng(720, 1600), { rotation: 2 })));
  await ws.nextFrame((f) => f.opcode === 0x02);
  const revPortraitTap = await postAction({ type: "tap", x: 0.25, y: 0.25 });
  assert.equal(revPortraitTap.status, 200);
  assert.equal(touchCalls.length, 9, "reverse portrait frames must fall back to ADB before dispatch");
  assert.match(readAdbLines().at(-1), /input tap 270 600$/);

  fs.writeFileSync(wmSizePath, "Physical size: 1080x2400\nOverride size: 720x1600\n");
  const overrideBridge = await createBridgeServer({ target, port: 0, autoStart: true });
  t.after(() => overrideBridge.close());
  const ws2 = await openRawWs({
    port: overrideBridge.port,
    path: `/ws?token=${encodeURIComponent(overrideBridge.token)}`,
  });
  t.after(() => ws2.close());
  await ws2.nextFrame((f) => f.opcode === 0x02);

  const overrideTap = await fetch(`${overrideBridge.controlUrl}/action`, {
    method: "POST",
    headers: {
      "X-RexPhone-Bridge-Token": overrideBridge.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ type: "tap", x: 0.5, y: 0.5 }),
  });
  assert.equal(overrideTap.status, 200);
  assert.equal(touchCalls.length, 9, "wm size override must fall back to ADB before dispatch");
  assert.match(readAdbLines().at(-1), /input tap 360 800$/);
});

test("sendEmulatorTouchTap handles confirmed non-delivery fallback and best-effort release on uncertain down", async (t) => {
  let mode = "unimplemented";
  let seen = [];
  const serverSessions = new Set();

  const server = http2.createServer();
  server.on("session", (s) => {
    s.on("error", () => {});
    serverSessions.add(s);
  });
  server.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => {
      const raw = Buffer.concat(chunks);
      const len = raw.readUInt32BE(1);
      const touches = decodeTouchEventPayload(raw.subarray(5, 5 + len));
      const pressure = touches[0]?.pressure;
      seen.push({ touches, auth: headers.authorization, session: stream.session });

      if (mode === "unimplemented") {
        stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "12", "grpc-message": "not implemented" });
        stream.end();
        return;
      }
      if (mode === "refused") {
        stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
        return;
      }
      if (mode === "timeout-down" && pressure === 1) {
        return;
      }
      if (mode === "drop-on-down" && pressure === 1) {
        stream.session.destroy();
        return;
      }
      if (mode === "timeout-up" && pressure === 0 && seen.filter((e) => e.touches[0]?.pressure === 0).length === 1) {
        return;
      }
      if (mode === "grpc-error-up" && pressure === 0 && seen.filter((e) => e.touches[0]?.pressure === 0).length === 1) {
        stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "14", "grpc-message": "temporarily unavailable" });
        stream.end();
        return;
      }
      if (mode === "grpc-error-up-hang-release" && pressure === 0) {
        if (seen.filter((e) => e.touches[0]?.pressure === 0).length === 1) {
          stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "13", "grpc-message": "internal error" });
          stream.end();
        }
        return;
      }
      if (mode === "grpc-error-up-goaway" && pressure === 0 && seen.filter((e) => e.touches[0]?.pressure === 0).length === 1) {
        stream.session.goaway(http2.constants.NGHTTP2_NO_ERROR);
        stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "14", "grpc-message": "shutting down" });
        stream.end();
        return;
      }
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(encodeGrpcMsg(Buffer.alloc(0)));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of serverSessions) s.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  const port = server.address().port;

  const connectClient = () => {
    const client = http2.connect(`http://127.0.0.1:${port}`);
    client.on("error", () => {});
    t.after(() => client.destroy());
    return client;
  };

  {
    seen = [];
    mode = "unimplemented";
    const conn = { client: connectClient(), token: "tok-1", touchUnsupported: false, goaway: false };
    assert.equal(await sendEmulatorTouchTap(conn, { x: 100, y: 200 }), "fallback");
    assert.equal(conn.touchUnsupported, true);
    assert.equal(seen.length, 1);
    assert.equal(await sendEmulatorTouchTap(conn, { x: 100, y: 200 }), "fallback");
    assert.equal(seen.length, 1, "cached touchUnsupported must skip further RPCs");
  }

  {
    seen = [];
    mode = "refused";
    const conn = { client: connectClient(), token: "tok-2", touchUnsupported: false, goaway: false };
    assert.equal(await sendEmulatorTouchTap(conn, { x: 100, y: 200 }), "fallback");
    assert.equal(conn.touchUnsupported, false);
    assert.equal(seen.length, 1);
  }

  {
    seen = [];
    mode = "timeout-down";
    const conn = { client: connectClient(), token: "tok-3", touchUnsupported: false, goaway: false };
    await assert.rejects(
      () => sendEmulatorTouchTap(conn, { x: 120, y: 340 }, { timeoutMs: 80, releaseTimeoutMs: 500 }),
      /timed out/,
    );
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0].touches, [{ x: 120, y: 340, identifier: 0, pressure: 1 }]);
    assert.deepEqual(seen[1].touches, [{ x: 120, y: 340, identifier: 0, pressure: 0 }]);
    assert.equal(seen[1].auth, "Bearer tok-3");
  }

  {
    seen = [];
    mode = "drop-on-down";
    const conn = { client: connectClient(), token: "tok-4", touchUnsupported: false, goaway: false };
    await assert.rejects(
      () => sendEmulatorTouchTap(conn, { x: 220, y: 440 }, { timeoutMs: 300, releaseTimeoutMs: 500 }),
    );
    assert.equal(seen.length, 1, "must not open a new connection or fall back on ambiguous drop");
  }

  {
    seen = [];
    mode = "timeout-up";
    const conn = { client: connectClient(), token: "tok-6", touchUnsupported: false, goaway: false };
    await assert.rejects(
      () => sendEmulatorTouchTap(conn, { x: 420, y: 640 }, { timeoutMs: 80, releaseTimeoutMs: 500 }),
      /timed out/,
    );
    assert.equal(seen.length, 3);
    assert.deepEqual(seen[0].touches, [{ x: 420, y: 640, identifier: 0, pressure: 1 }]);
    assert.deepEqual(seen[1].touches, [{ x: 420, y: 640, identifier: 0, pressure: 0 }]);
    assert.deepEqual(seen[2].touches, [{ x: 420, y: 640, identifier: 0, pressure: 0 }]);
  }

  {
    seen = [];
    mode = "grpc-error-up";
    const sessionsBefore = serverSessions.size;
    const conn = { client: connectClient(), token: "tok-7", touchUnsupported: false, goaway: false };
    await assert.rejects(
      () => sendEmulatorTouchTap(conn, { x: 510, y: 820 }, { timeoutMs: 300, releaseTimeoutMs: 500 }),
      /temporarily unavailable/,
    );
    assert.equal(serverSessions.size - sessionsBefore, 1);
    assert.deepEqual(seen.map((e) => e.touches[0].pressure), [1, 0, 0]);
    assert.equal(seen[2].auth, "Bearer tok-7");
    assert.equal(seen[2].session, seen[0].session);
  }

  {
    seen = [];
    mode = "grpc-error-up-hang-release";
    const conn = { client: connectClient(), token: "tok-8", touchUnsupported: false, goaway: false };
    const startedAt = Date.now();
    await assert.rejects(
      () => sendEmulatorTouchTap(conn, { x: 530, y: 840 }, { timeoutMs: 300, releaseTimeoutMs: 90 }),
      /internal error/,
    );
    assert.ok(Date.now() - startedAt < 1_000);
    assert.deepEqual(seen.map((e) => e.touches[0].pressure), [1, 0, 0]);
  }

  {
    seen = [];
    mode = "grpc-error-up-goaway";
    const sessionsBefore = serverSessions.size;
    const client = connectClient();
    const conn = { client, token: "tok-9", touchUnsupported: false, goaway: false };
    client.on("goaway", () => { conn.goaway = true; });
    await assert.rejects(
      () => sendEmulatorTouchTap(conn, { x: 540, y: 850 }, { timeoutMs: 300, releaseTimeoutMs: 500 }),
      /shutting down/,
    );
    assert.equal(serverSessions.size - sessionsBefore, 1);
    assert.deepEqual(seen.map((e) => e.touches[0].pressure), [1, 0]);
  }
});
