import test from "node:test";
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { IncomingMessage, ServerResponse } from "node:http";
import express from "express";
import { createTerminalManager, createTerminalRouter } from "../src/terminal-router.js";

const id = "ca5735a3-b641-4d50-a161-5f09d06954f5";
async function harness(t) {
  const state = { opens: 0, inputs: [], sizes: [], killed: 0, touches: [], output: null, finish: null, record: { _id: id, userId: "owner", challengeId: "fixture", sandboxId: "sandbox-1", workspaceDirectory: "/workspace", status: "ready", createdAt: new Date(), lastActivityAt: new Date() } };
  const manager = createTerminalManager({ openPty: async (_record, onData) => {
    state.opens++;
    state.output = (text) => onData(new TextEncoder().encode(text));
    onData(new TextEncoder().encode("sandbox$ "));
    return { wait: () => new Promise((resolve) => { state.finish = resolve; }), sendInput: async (data) => state.inputs.push(data), resize: async (cols, rows) => state.sizes.push([cols, rows]), kill: async () => { state.killed++; state.finish?.({ exitCode: 0 }); }, disconnect: async () => {} };
  } });
  const app = express();
  app.use((req, _res, next) => { req.userId = req.get("x-test-user"); next(); });
  app.use("/sessions/:sessionId/terminal", createTerminalRouter({ manager, getSessionRecord: async (key) => key === id ? state.record : null, touchSession: async (key) => state.touches.push(key), readFiles: async () => ({ "src/app.js": "terminal edit" }) }));
  const sockets = new Set();
  t.after(async () => { await manager.closeAll(); for (const socket of sockets) socket.destroy(); });
  // Exercise Express in process: no network, secrets, database, or real sandbox.
  const request = (path, body, user = "owner") => new Promise((resolve, reject) => {
    let raw = "";
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { raw += chunk.toString(); done(); if (path === "stream" && raw.includes("event: ready")) finish(); } });
    Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
    sockets.add(socket);
    const req = new IncomingMessage(socket);
    req.method = body === undefined ? "GET" : "POST";
    req.url = `/sessions/${id}/terminal/${path}`;
    req.headers = { "content-type": "application/json", ...(user ? { "x-test-user": user } : {}) };
    req.body = body;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    function finish() {
      const headers = new Headers(Object.entries(res.getHeaders()).map(([name, value]) => [name, String(value)]));
      const encoded = raw.slice(raw.indexOf("\r\n\r\n") + 4);
      // Node emits chunk framing for streamed responses; JSON responses have length.
      const responseBody = headers.has("content-length") ? encoded : encoded.replace(/^[0-9a-f]+\r\n/gm, "").replace(/\r\n0\r\n\r\n$/, "");
      resolve({ status: res.statusCode, headers, json: async () => JSON.parse(responseBody), streamText: () => raw, close: () => res.destroy() });
    }
    res.on("finish", finish);
    res.on("error", reject);
    app.handle(req, res);
  });
  return { state, manager, request };
}

test("terminal denies anonymous, other owners, inactive and expired sessions before opening a PTY", async (t) => {
  const { state, request } = await harness(t);
  assert.equal((await request("input", { data: "pwd\r" }, "")).status, 401);
  assert.equal((await request("input", { data: "pwd\r" }, "other")).status, 404);
  state.record.status = "provisioning";
  assert.equal((await request("input", { data: "pwd\r" })).status, 409);
  state.record.status = "ready";
  state.record.createdAt = new Date(Date.now() - 31 * 60000);
  assert.equal((await request("input", { data: "pwd\r" })).status, 409);
  state.record.createdAt = new Date(); state.record.lastActivityAt = new Date(Date.now() - 26 * 60000);
  assert.equal((await request("files")).status, 409);
  assert.equal(state.opens, 0);
});

test("raw PTY input preserves control characters and serializes the session opening", async (t) => {
  const { state, request } = await harness(t);
  const responses = await Promise.all([request("input", { data: "cd src\r" }), request("input", { data: "\x03" })]);
  assert.deepEqual(responses.map((response) => response.status), [204, 204]);
  assert.equal(state.opens, 1);
  assert.deepEqual(state.inputs, ["cd src\r", "\x03"]);
  assert.equal(state.touches.length, 2);
  assert.equal((await request("resize", { cols: 120, rows: 30 })).status, 204);
  assert.deepEqual(state.sizes, [[120, 30]]);
});

test("rejects malformed/oversized input and dimensions, and blocks typing during official runs", async (t) => {
  const { state, request } = await harness(t);
  for (const body of [{ data: "" }, { data: "x".repeat(8193) }, { command: "pwd" }, { data: "pwd", sandboxId: "other" }]) assert.equal((await request("input", body)).status, 400);
  assert.equal((await request("resize", { cols: 9999, rows: 20 })).status, 400);
  state.record.status = "running";
  assert.equal((await request("input", { data: "touch test.js\r" })).status, 409);
  assert.equal((await request("files")).status, 409);
  assert.equal(state.opens, 0);
});

test("SSE replays buffered output on reconnect without replacing the working shell", async (t) => {
  const { state, manager, request } = await harness(t);
  const terminal = await manager.get(state.record);
  state.output("hello\r\n");
  const response = await request("stream");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /event-stream/);
  const text = response.streamText();
  assert.match(text, /event: reset/);
  assert.match(text, /sandbox\$ /);
  assert.match(text, /hello/);
  assert.match(text, /event: ready/);
  response.close();
  assert.equal(await manager.get(state.record), terminal);
  assert.equal(state.opens, 1);
  await manager.close(id);
  assert.equal(state.killed, 1);
});

test("terminal file sync returns saved sandbox contents without accepting caller-controlled paths", async (t) => {
  const { request } = await harness(t);
  const response = await request("files");
  assert.deepEqual(await response.json(), { files: { "src/app.js": "terminal edit" } });
});

test("manager bounds replay history and isolates different challenge sessions", async () => {
  const outputs = new Map();
  const manager = createTerminalManager({ openPty: async (record, onData) => { outputs.set(record._id, onData); return { wait: () => new Promise(() => {}), kill: async () => {}, disconnect: async () => {} }; } });
  const first = await manager.get({ _id: "first" });
  const second = await manager.get({ _id: "second" });
  outputs.get("first")(new TextEncoder().encode("x".repeat(1000000)));
  let firstHistory = "", secondHistory = "";
  first.subscribe((event, data) => { if (event === "output") firstHistory += data.data; });
  second.subscribe((event, data) => { if (event === "output") secondHistory += data.data; });
  assert.ok(firstHistory.length <= 256 * 1024);
  assert.equal(secondHistory, "");
  await manager.closeAll();
});
