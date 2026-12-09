import test from "node:test";
import assert from "node:assert/strict";
import { createSandboxTerminalAccess } from "../src/sandbox-terminal.js";

const record = { _id: "session-one", sandboxId: "sandbox-one", workspaceDirectory: "/learner/project" };
function fixture({ exists = false, failure, size = 12, content = "const x = 1;" } = {}) {
  const calls = [];
  const handle = { waitForConnection: async () => { if (failure) throw failure; }, disconnect: async () => calls.push(["disconnect"]) };
  const access = createSandboxTerminalAccess({ getSandbox: async (id) => { calls.push(["sandbox", id]); return {
    process: {
      getPtySessionInfo: async (id) => { calls.push(["info", id]); if (!exists) throw Object.assign(new Error("missing"), { statusCode: 404 }); },
      createPty: async (options) => { calls.push(["create", options]); return handle; },
      connectPty: async (id, options) => { calls.push(["connect", id, options]); return handle; },
    },
    fs: { getFileDetails: async (path) => { calls.push(["stat", path]); return { size }; }, downloadFile: async (path) => { calls.push(["download", path]); return Buffer.from(content); } },
  }; } });
  return { access, calls };
}

test("opens a PTY in the owned sandbox directory without forwarding server environment", async () => {
  const { access, calls } = fixture();
  const onData = () => {};
  await access.open(record, onData);
  assert.deepEqual(calls[0], ["sandbox", "sandbox-one"]);
  assert.deepEqual(calls.find(([name]) => name === "create")[1], { id: "terminal-session-one", cwd: "/learner/project", cols: 100, rows: 20, envs: { TERM: "xterm-256color" }, onData });
});

test("reconnects to an existing shell and disconnects failed handles", async () => {
  const first = fixture({ exists: true });
  await first.access.open(record, () => {});
  assert.ok(first.calls.some(([name]) => name === "connect"));
  assert.ok(!first.calls.some(([name]) => name === "create"));
  const second = fixture({ failure: new Error("connection failed") });
  await assert.rejects(second.access.open(record, () => {}), /connection failed/);
  assert.ok(second.calls.some(([name]) => name === "disconnect"));
});

test("pulls only manifest-approved editable files and rejects binary or oversized contents", async () => {
  const challenge = { editablePaths: ["src/app.js"], files: [{ path: "src/app.js" }, { path: "tests/hidden.js" }, { path: ".env" }, { path: "package.json" }] };
  const first = fixture();
  assert.deepEqual(await first.access.readFiles(record, challenge), { "src/app.js": "const x = 1;" });
  assert.deepEqual(first.calls.filter(([name]) => name === "download"), [["download", "/learner/project/src/app.js"]]);
  const second = fixture({ size: 100001 });
  await assert.rejects(second.access.readFiles(record, challenge), /Unsupported/);
  assert.ok(!second.calls.some(([name]) => name === "download"));
  const third = fixture({ content: "abc\x00def" });
  await assert.rejects(third.access.readFiles(record, challenge), /Unsupported/);
});
