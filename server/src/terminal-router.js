import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";

const size = z.object({ cols: z.number().int().min(20).max(300), rows: z.number().int().min(4).max(100) }).strict();
const input = z.object({ data: z.string().min(1).max(8192) }).strict();

// Output stays in memory and is never written to analytics, logs, or chat.
// This manager holds one PTY connection per sandbox; SSE reconnects reuse it.
export function createTerminalManager({ openPty }) {
  const terminals = new Map();
  async function get(record) {
    const key = record._id;
    if (terminals.has(key)) return terminals.get(key);
    const pending = (async () => {
      const listeners = new Set();
      const chunks = [];
      let bytes = 0;
      let ended = false;
      const decoder = new TextDecoder();
      const publish = (event, data) => { for (const listener of listeners) listener(event, data); };
      const handle = await openPty(record, (data) => {
        const text = decoder.decode(data, { stream: true });
        if (!text) return;
        chunks.push(text);
        bytes += Buffer.byteLength(text);
        while (bytes > 256 * 1024 && chunks.length > 1) bytes -= Buffer.byteLength(chunks.shift());
        // A single giant write must not leave an unbounded replay buffer.
        if (bytes > 256 * 1024) { chunks[0] = chunks[0].slice(-65536); bytes = Buffer.byteLength(chunks[0]); }
        publish("output", { data: text });
      });
      void handle.wait().then((result) => { ended = true; publish("exit", { exitCode: result.exitCode ?? null }); }).catch(() => { ended = true; publish("terminal-error", { message: "Terminal disconnected. Reconnect to open a new shell." }); });
      return {
        handle,
        get ended() { return ended; },
        subscribe(listener) {
          listener("reset", {});
          for (const data of chunks) listener("output", { data });
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async close() { ended = true; publish("exit", { exitCode: null }); listeners.clear(); await handle.kill().catch(() => {}); await handle.disconnect().catch(() => {}); },
      };
    })();
    terminals.set(key, pending);
    try { return await pending; } catch (error) { if (terminals.get(key) === pending) terminals.delete(key); throw error; }
  }
  async function close(id) {
    const pending = terminals.get(id);
    terminals.delete(id);
    if (pending) { const terminal = await pending.catch(() => null); if (terminal) await terminal.close(); }
  }
  return { get, close, async closeAll() { await Promise.allSettled([...terminals.keys()].map(close)); } };
}

// Mounted after auth and ownership middleware; also enforces ownership itself.
export function createTerminalRouter({ manager, getSessionRecord, touchSession, readFiles, idleMinutes = 25, ttlMinutes = 30 }) {
  const router = Router({ mergeParams: true });
  const streams = new Map();
  router.use(rateLimit({ windowMs: 60_000, limit: 600, keyGenerator: (req) => String(req.userId), standardHeaders: "draft-8", legacyHeaders: false }));
  router.use(async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!req.userId) return res.status(401).json({ error: "Log in to use the terminal." });
    const record = await getSessionRecord(req.params.sessionId);
    if (!record || record.userId !== req.userId) return res.status(404).json({ error: "This lab session isn’t available." });
    const age = Date.now() - new Date(record.createdAt).getTime();
    const idle = Date.now() - new Date(record.lastActivityAt).getTime();
    if (!["ready", "running"].includes(record.status) || !record.sandboxId || !record.workspaceDirectory || !Number.isFinite(age) || !Number.isFinite(idle) || age >= ttlMinutes * 60000 || idle >= idleMinutes * 60000) return res.status(409).json({ error: "The terminal needs an active sandbox. Wait for it to start or restart your session." });
    req.terminalRecord = record;
    next();
  });
  router.get("/stream", async (req, res) => {
    let unsubscribe = () => {};
    let heartbeat;
    let expiry;
    let acquired = false;
    const key = req.params.sessionId;
    const cleanup = () => { unsubscribe(); clearInterval(heartbeat); clearTimeout(expiry); if (acquired) { streams.set(key, Math.max(0, (streams.get(key) || 1) - 1)); if (!streams.get(key)) streams.delete(key); acquired = false; } };
    res.on("close", cleanup);
    try {
      if ((streams.get(key) || 0) >= 3) return res.status(429).json({ error: "Close another terminal connection before opening this one." });
      streams.set(key, (streams.get(key) || 0) + 1);
      acquired = true;
      let terminal = await manager.get(req.terminalRecord);
      if (terminal.ended) { await manager.close(key); terminal = await manager.get(req.terminalRecord); }
      if (res.destroyed) return cleanup();
      res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.flushHeaders();
      const emit = (event, data) => {
        if (res.destroyed || res.writableEnded) return;
        // Disconnect slow clients instead of buffering unlimited terminal output.
        if (res.writableLength > 512 * 1024) return res.end();
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      unsubscribe = terminal.subscribe(emit);
      emit("ready", {});
      heartbeat = setInterval(async () => {
        try {
          const current = await getSessionRecord(key);
          if (!current || !["ready", "running"].includes(current.status) || current.sandboxId !== req.terminalRecord.sandboxId || Date.now() - new Date(current.createdAt).getTime() >= ttlMinutes * 60000 || Date.now() - new Date(current.lastActivityAt).getTime() >= idleMinutes * 60000) { emit("terminal-error", { message: "Your sandbox session has ended." }); res.end(); await manager.close(key); return; }
          res.write(": heartbeat\n\n");
        } catch { emit("terminal-error", { message: "Terminal connection interrupted. Reconnect to continue." }); res.end(); }
      }, 15000);
      // Reconnect before the frontend proxy's request deadline; the PTY survives.
      expiry = setTimeout(() => res.end(), 210000);
    } catch { if (!res.headersSent && !res.destroyed) res.status(502).json({ error: "Couldn’t connect to the sandbox terminal. Try reconnecting." }); else res.end(); cleanup(); }
  });
  router.post("/input", async (req, res) => {
    const parsed = input.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Terminal input must contain 1–8192 characters." });
    if (req.terminalRecord.status !== "ready") return res.status(409).json({ error: "Wait for the test run to finish before typing in the terminal." });
    try { const terminal = await manager.get(req.terminalRecord); if (terminal.ended) return res.status(409).json({ error: "The shell has exited. Reconnect to continue." }); await terminal.handle.sendInput(parsed.data.data); await touchSession(req.params.sessionId); res.status(204).end(); }
    catch { res.status(502).json({ error: "Terminal input failed. Reconnect before continuing." }); }
  });
  router.post("/resize", async (req, res) => {
    const parsed = size.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid terminal dimensions." });
    try { const terminal = await manager.get(req.terminalRecord); await terminal.handle.resize(parsed.data.cols, parsed.data.rows); res.status(204).end(); }
    catch { res.status(502).json({ error: "Couldn’t resize the terminal." }); }
  });
  router.get("/files", async (req, res) => {
    if (req.terminalRecord.status !== "ready") return res.status(409).json({ error: "Wait for the test run to finish before syncing files." });
    try { const files = await readFiles(req.terminalRecord); await touchSession(req.params.sessionId); res.json({ files }); }
    catch { res.status(502).json({ error: "Couldn’t read the project files. Check that they still exist and are text files under 100 KB." }); }
  });
  return router;
}
