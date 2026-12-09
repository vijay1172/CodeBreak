import { createHash, randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { config } from "./config.js";
import { createCoachRouter, coachErrorHandler } from "./coach-router.js";
import { createTerminalManager, createTerminalRouter } from "./terminal-router.js";
import { selectCoachGuidance } from "./gemini-coach.js";
import { assertEditableFiles, getChallenge, listChallenges, publicChallenge } from "./challenges.js";
import {
  deleteSandbox,
  openSandboxTerminal,
  readSandboxEditableFiles,
  getSandboxPreviewUrl,
  getSandboxRuntimeLogs,
  provisionSandbox,
  runSandboxTests,
  syncSandboxFiles,
} from "./daytona.js";
import { parseTestRun } from "./result-parser.js";
import { RUNTIME_HTTP_PREFIX } from "./runtime-inspector.js";
import { previewHostForSession, previewProxyConfigured, previewProxyHandler, signPreviewToken } from "./preview-proxy.js";
import { accountRouter, requireAccount, requireAdmin, saveProgress, setupAccounts } from "./accounts.js";
import { createUnsubscribeHandler } from "./unsubscribe.js";
import { createMachineCodingRouter, hasMachineCodingPremium, PREMIUM_CHALLENGE_IDS } from "./machine-coding.js";
import { createProfileRouter } from "./profiles.js";
import { database, eventsCollection } from "./session-store.js";
import {
  closeSessionStore,
  connectSessionStore,
  createChallengeReport,
  createSessionRecord,
  getSessionRecord,
  listExpiredSessions,
  markSessionDeleted,
  markSessionDeleting,
  markSessionError,
  markSessionReady,
  markSessionRunning,
  saveSessionFiles,
  saveSessionRun,
  touchSession,
} from "./session-store.js";

const createSessionSchema = z.object({
  challengeId: z.string().min(1).max(120),
});

const runTestsSchema = z.object({
  files: z.record(z.string(), z.string()),
});

const challengeReportSchema = z.object({
  sessionId: z.string().uuid().optional(),
  details: z.string().trim().max(2_000).optional(),
});

const terminalManager = createTerminalManager({ openPty: openSandboxTerminal });
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(helmet());
// The preview host ({sessionId}.{suffix}) streams student sandboxes through
// this service so the browser never touches Daytona's proxy domain. It must
// mount before express.json: the proxy buffers write bodies itself, and a
// body parser that consumes the stream first would hang every write.
if (previewProxyConfigured()) app.use(previewProxyHandler);
app.use(express.json({ limit: "2mb" }));
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || config.clientOrigins.includes(origin)) return callback(null, true);
      return callback(new Error("Origin is not allowed"));
    },
  }),
);

function redactSecrets(value) {
  return String(value)
    .replace(/(mongodb(\+srv)?|https?):\/\/[^@\s/:]+:[^@\s]+@/gi, "$1://[redacted]@")
    .replace(/\b(?:re|sk|ghp)_[A-Za-z0-9_-]{16,}\b/g, "[redacted-key]")
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, "Bearer [redacted]");
}

function safeError(error) {
  return redactSecrets(String(error?.message || error || "Unknown error")).slice(0, 20_000);
}

function writeServerEvent(response, event, data) {
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function emitRuntimeLine(response, channel, rawLine) {
  const line = redactSecrets(rawLine).slice(0, 20_000);
  if (!line.trim()) return;
  const markerAt = line.indexOf(RUNTIME_HTTP_PREFIX);
  if (markerAt !== -1) {
    try {
      const event = JSON.parse(line.slice(markerAt + RUNTIME_HTTP_PREFIX.length));
      writeServerEvent(response, "network", event);
      return;
    } catch {}
  }
  writeServerEvent(response, "log", {
    channel,
    message: line,
    timestamp: new Date().toISOString(),
  });
}

function tooManyRequests(message) {
  return (_req, res) => {
    res.status(429).json({ error: message });
  };
}

// Coarse per-IP backstop for direct hits on this service. Traffic proxied through
// the Vercel frontend shares an egress address, so this threshold is deliberately
// high; fine-grained per-IP limits live in the frontend proxy and per-user limits below.
const directTrafficLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 3_000,
  skip: (req) => /^\/sessions\/[0-9a-f-]{36}\/terminal\/(input|resize)$/.test(req.path),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: tooManyRequests("Too many requests. Please slow down and try again shortly."),
});
const trackSchema = z.object({
  kind: z.enum(["pageview", "challenge_view", "lab_open", "machine_coding_view", "machine_coding_paywall_open", "machine_coding_run", "machine_coding_complete"]),
  path: z.string().min(1).max(300),
  challengeId: z.string().trim().max(120).optional(),
  referrerHost: z.string().trim().max(253).optional(),
});

// Public, anonymous beacon. Registered before the global /api limiter so pageview
// pings never consume the interactive budget. Visitor ids are salted hashes —
// no raw IPs, cookies, or fingerprints are stored, and events expire after 180 days.
const trackLimiter = rateLimit({
  windowMs: 60_000,
  limit: 900,
  standardHeaders: false,
  legacyHeaders: false,
  handler: (_req, res) => res.status(204).end(),
});

app.post("/api/track", trackLimiter, async (req, res) => {
  const parsed = trackSchema.safeParse(req.body);
  if (!parsed.success) return res.status(204).end();
  const ip = req.get("x-client-ip") || req.ip || "unknown";
  const ua = req.get("x-client-ua") || "";
  const visitorId = createHash("sha256").update(`${ip}|${ua}`).digest("hex").slice(0, 32);
  const device = /iPad|Tablet/i.test(ua) ? "tablet" : /Mobi|Android|iPhone/i.test(ua) ? "mobile" : "desktop";
  const candidateHost = parsed.data.referrerHost?.toLowerCase().replace(/^www\./, "");
  const isHost = candidateHost && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(candidateHost);
  const referrerHost = isHost && !["brokenrepo.tech", "localhost"].includes(candidateHost) ? candidateHost : "direct";
  const event = {
    kind: parsed.data.kind,
    path: parsed.data.path,
    challengeId: parsed.data.challengeId || null,
    visitorId,
    referrerHost,
    device,
    country: (req.get("x-client-country") || "").slice(0, 2).toUpperCase() || null,
    createdAt: new Date(),
  };
  try { await eventsCollection().insertOne(event); } catch {}
  return res.status(204).end();
});

app.use("/api", directTrafficLimiter);
app.get("/api/unsubscribe", createUnsubscribeHandler({ database, secret: config.unsubscribeSecret }));

const testRunLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 40,
  keyGenerator: (req) => String(req.userId),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: tooManyRequests("You’ve run a lot of tests in a short time. Please wait a few minutes before running more."),
});

const sandboxStartLimiter = rateLimit({
  windowMs: 60 * 60_000,
  limit: 10,
  keyGenerator: (req) => String(req.userId),
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: tooManyRequests("You’ve started many lab sessions this hour. Please try again later."),
});

function serializeSession(record) {
  return {
    sessionId: record._id,
    challengeId: record.challengeId,
    status: record.status,
    files: record.files,
    error: record.error,
    lastRun: record.lastRun,
    lastActivityAt: record.lastActivityAt,
  };
}

async function provisionSession(sessionId, challenge) {
  let provisioned;
  try {
    provisioned = await provisionSandbox({ sessionId, challenge });
    const current = await getSessionRecord(sessionId);
    if (["deleted", "deleting"].includes(current?.status)) {
      await deleteSandbox(provisioned.sandboxId);
      return;
    }
    // The terminal and editor must start from the same saved attempt.
    const persistedChanges = Object.fromEntries(Object.entries(current?.files || {}).filter(([path, content]) => challenge.files.find((file) => file.path === path)?.content !== content));
    if (Object.keys(persistedChanges).length) {
      await syncSandboxFiles({ ...provisioned, files: persistedChanges, previewMode: challenge.previewMode });
    }
    const latest = await getSessionRecord(sessionId);
    if (!latest || ["deleted", "deleting"].includes(latest.status)) {
      await deleteSandbox(provisioned.sandboxId);
      return;
    }
    await markSessionReady(sessionId, provisioned);
  } catch (error) {
    if (provisioned?.sandboxId) await deleteSandbox(provisioned.sandboxId).catch(() => {});
    const current = await getSessionRecord(sessionId);
    if (current && !["deleted", "deleting"].includes(current.status)) await markSessionError(sessionId, safeError(error));
  }
}

async function destroySession(record) {
  if (record.status === "deleted" || record.status === "deleting") return;
  await markSessionDeleting(record._id);
  try {
    await terminalManager.close(record._id);
    await deleteSandbox(record.sandboxId);
  } finally {
    await markSessionDeleted(record._id);
  }
}

app.get("/health", (_req, res) => {
  res.set("Cache-Control", "no-store").json({
    status: "ok",
    ok: true,
    service: "brokenrepo-orchestrator",
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || "production",
  });
});

app.get("/api/challenges", (_req, res) => {
  res.json({ challenges: listChallenges() });
});

app.use("/api/auth", accountRouter);
app.use("/api/profiles", createProfileRouter({ database, requireAccount, challenges: listChallenges }));
app.use("/api/machine-coding", createMachineCodingRouter({
  database,
  requireAccount,
  keyId: config.razorpayKeyId,
  keySecret: config.razorpayKeySecret,
}));
app.get("/api/progress", requireAccount, async (req, res) => {
  const progress = await database().collection("progress").find({ userId: req.userId }, { projection: { files: 0, lastResult: 0, userId: 0, _id: 0 } }).toArray();
  res.set("Cache-Control", "no-store").json({ progress });
});

// Solve-time stopwatch, stored on the per-user/per-challenge progress record so
// it survives refreshes and session churn. The server owns the clock: elapsed
// time is derived from accumulatedMs + (runningSince ? now - runningSince : 0).
const stopwatchSchema = z.object({
  challengeId: z.string().min(1).max(120),
  action: z.enum(["start", "pause", "reset"]),
});
app.post("/api/progress/stopwatch", requireAccount, async (req, res) => {
  const parsed = stopwatchSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid stopwatch update" });
  const { challengeId, action } = parsed.data;
  const progress = await database().collection("progress").findOne({ userId: req.userId, challengeId });
  const stopwatch = progress?.stopwatch ?? { accumulatedMs: 0, runningSince: null, started: false };
  const now = Date.now();
  if (action === "start" && !stopwatch.runningSince) { stopwatch.runningSince = now; stopwatch.started = true; }
  if (action === "pause" && stopwatch.runningSince) { stopwatch.accumulatedMs += now - stopwatch.runningSince; stopwatch.runningSince = null; }
  if (action === "reset") { stopwatch.accumulatedMs = 0; stopwatch.runningSince = null; stopwatch.started = false; }
  await database().collection("progress").updateOne(
    { userId: req.userId, challengeId },
    { $set: { stopwatch, updatedAt: new Date() }, $setOnInsert: { userId: req.userId, challengeId, startedAt: new Date() } },
    { upsert: true },
  );
  return res.json({
    elapsedMs: stopwatch.accumulatedMs + (stopwatch.runningSince ? Date.now() - stopwatch.runningSince : 0),
    running: Boolean(stopwatch.runningSince),
    started: stopwatch.started,
  });
});
app.use("/api/sessions", requireAccount);
app.use("/api/sessions/:sessionId", async (req, res, next) => {
  const record = await getSessionRecord(req.params.sessionId);
  if (!record || record.userId !== req.userId) return res.status(404).json({ error: "This lab session isn’t available. Open a challenge to start again." });
  res.set("Cache-Control", "no-store");
  next();
});

app.use("/api/sessions/:sessionId/terminal", createTerminalRouter({
  manager: terminalManager, getSessionRecord, touchSession,
  readFiles: async (record) => {
    const challenge = await getChallenge(record.challengeId);
    if (!challenge) throw new Error("Challenge unavailable");
    return readSandboxEditableFiles(record, challenge);
  },
  idleMinutes: config.sessionIdleMinutes, ttlMinutes: config.sessionTtlMinutes,
}));

app.use("/api/sessions/:sessionId/coach", createCoachRouter({
  getSessionRecord,
  getChallenge,
  touchSession,
  selectGuidance: (context, options) => selectCoachGuidance(context, {
    ...options,
    apiKey: config.geminiApiKey,
    model: config.geminiModel,
  }),
  idleMinutes: config.sessionIdleMinutes,
  ttlMinutes: config.sessionTtlMinutes,
}));

app.get("/api/challenges/:challengeId", async (req, res) => {
  const challenge = await getChallenge(req.params.challengeId);
  if (!challenge) return res.status(404).json({ error: "Challenge not found" });
  if (PREMIUM_CHALLENGE_IDS.has(challenge.id)) {
    return requireAccount(req, res, async () => {
      const user = await database().collection("users").findOne({ _id: req.userId }, { projection: { machineCodingPremiumUntil: 1 } });
      if (!hasMachineCodingPremium(user)) return res.status(403).json({ error: "A BrokenRepo premium pass is required for this challenge." });
      return res.json(publicChallenge(challenge));
    });
  }
  return res.json(publicChallenge(challenge));
});

app.post("/api/challenges/:challengeId/reports", requireAccount, async (req, res) => {
  const parsed = challengeReportSchema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: "Invalid challenge report" });
  const challenge = await getChallenge(req.params.challengeId);
  if (!challenge) return res.status(404).json({ error: "Challenge not found" });
  const report = await createChallengeReport({
    challengeId: challenge.id,
    sessionId: parsed.data.sessionId,
    details: parsed.data.details,
  });
  return res.status(201).json(report);
});

app.post("/api/sessions", sandboxStartLimiter, async (req, res) => {
  const parsed = createSessionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "A valid challengeId is required" });

  const challenge = await getChallenge(parsed.data.challengeId);
  if (!challenge) return res.status(404).json({ error: "Challenge not found" });
  if (PREMIUM_CHALLENGE_IDS.has(challenge.id)) {
    const user = await database().collection("users").findOne({ _id: req.userId }, { projection: { machineCodingPremiumUntil: 1 } });
    if (!hasMachineCodingPremium(user)) return res.status(403).json({ error: "A BrokenRepo premium pass is required for this challenge." });
  }

  const activeSessions = await database().collection("sessions").countDocuments({
    userId: req.userId,
    status: { $in: ["provisioning", "ready", "running"] },
  });
  if (activeSessions >= 3) {
    return res.status(429).json({ error: "You already have three active lab sessions. End one before starting another." });
  }

  const sessionId = randomUUID();
  const editable = new Set(challenge.editablePaths);
  let files = Object.fromEntries(
    challenge.files.filter((file) => editable.has(file.path)).map((file) => [file.path, file.content]),
  );
  const saved = await database().collection("progress").findOne({ userId: req.userId, challengeId: challenge.id });
  if (saved?.files) files = { ...files, ...saved.files };
  const starterFiles = challenge.files;
  challenge.files = challenge.files.map((file) => ({ ...file, content: files[file.path] ?? file.content }));
  await createSessionRecord({ id: sessionId, challengeId: challenge.id, files, userId: req.userId });
  void provisionSession(sessionId, { ...challenge, files: starterFiles });

  const stopwatch = saved?.stopwatch ? {
    elapsedMs: (saved.stopwatch.accumulatedMs || 0) + (saved.stopwatch.runningSince ? Date.now() - saved.stopwatch.runningSince : 0),
    running: Boolean(saved.stopwatch.runningSince),
    started: Boolean(saved.stopwatch.started),
  } : null;

  return res.status(202).json({
    sessionId,
    status: "provisioning",
    challenge: publicChallenge(challenge),
    starterFiles: starterFiles.filter(file => editable.has(file.path)),
    stopwatch,
  });
});

app.get("/api/sessions/:sessionId", async (req, res) => {
  const record = await getSessionRecord(req.params.sessionId);
  if (!record) return res.status(404).json({ error: "Session not found" });
  if (record.status !== "deleted") await touchSession(record._id);
  return res.json(serializeSession(record));
});

app.get("/api/sessions/:sessionId/preview", async (req, res) => {
  const record = await getSessionRecord(req.params.sessionId);
  if (!record) return res.status(404).json({ error: "Session not found" });
  if (record.status !== "ready" && record.status !== "running") {
    return res.status(409).json({ error: "The dev server is still starting.", status: record.status });
  }
  const challenge = await getChallenge(record.challengeId);
  if (!challenge?.previewEnabled) {
    return res.status(404).json({ error: "This exercise does not expose a browser preview." });
  }
  try {
    const preview = await getSandboxPreviewUrl({
      sandboxId: record.sandboxId,
      port: record.previewPort || 3000,
    });
    await touchSession(record._id);
    if (previewProxyConfigured()) {
      return res.json({
        ...preview,
        proxyUrl: `https://${previewHostForSession(record._id)}/${signPreviewToken(record._id)}/`,
      });
    }
    return res.json(preview);
  } catch (error) {
    return res.status(502).json({ error: `Dev server offline. ${safeError(error)}` });
  }
});

app.get("/api/sessions/:sessionId/logs/stream", async (req, res) => {
  const record = await getSessionRecord(req.params.sessionId);
  if (!record) return res.status(404).json({ error: "Session not found" });
  if (!record.sandboxId || !record.appSessionId || !record.appCommandId) {
    return res.status(409).json({ error: "Runtime logs will connect when the server is ready." });
  }

  res.status(200).set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  writeServerEvent(res, "reset", {});

  let closed = false;
  let timer;
  let lastRuntimeState = "";
  const streams = {
    stdout: { snapshot: "", remainder: "" },
    stderr: { snapshot: "", remainder: "" },
  };

  const emitDelta = (channel, snapshot) => {
    const state = streams[channel];
    const delta = snapshot.slice(state.snapshot.length);
    state.snapshot = snapshot;
    if (!delta) return;
    const lines = (state.remainder + delta).split(/\r?\n/);
    state.remainder = lines.pop() || "";
    for (const line of lines) emitRuntimeLine(res, channel, line);
  };

  const poll = async () => {
    if (closed) return;
    try {
      const runtime = await getSandboxRuntimeLogs({
        sandboxId: record.sandboxId,
        appSessionId: record.appSessionId,
        appCommandId: record.appCommandId,
      });
      if (
        !runtime.stdout.startsWith(streams.stdout.snapshot)
        || !runtime.stderr.startsWith(streams.stderr.snapshot)
      ) {
        writeServerEvent(res, "reset", {});
        streams.stdout = { snapshot: "", remainder: "" };
        streams.stderr = { snapshot: "", remainder: "" };
      }
      emitDelta("stdout", runtime.stdout);
      emitDelta("stderr", runtime.stderr);
      const runtimeState = runtime.running ? "running" : `stopped:${runtime.exitCode}`;
      if (runtimeState !== lastRuntimeState) {
        lastRuntimeState = runtimeState;
        writeServerEvent(res, "runtime-status", {
          running: runtime.running,
          exitCode: runtime.exitCode,
        });
      }
      timer = setTimeout(poll, 1200);
    } catch (error) {
      writeServerEvent(res, "runtime-error", { message: safeError(error) });
      timer = setTimeout(poll, 3000);
    }
  };

  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
  req.on("close", () => {
    closed = true;
    clearTimeout(timer);
    clearInterval(heartbeat);
  });
  await touchSession(record._id);
  void poll();
});

app.post("/api/sessions/:sessionId/run", testRunLimiter, async (req, res) => {
  const parsed = runTestsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "files must be a text-file map" });

  const record = await getSessionRecord(req.params.sessionId);
  if (!record) return res.status(404).json({ error: "Session not found" });
  if (record.status !== "ready") {
    return res.status(409).json({ error: `Session is ${record.status}`, status: record.status });
  }

  const challenge = await getChallenge(record.challengeId);
  if (!challenge) return res.status(410).json({ error: "Challenge content is unavailable" });

  try {
    assertEditableFiles(challenge, parsed.data.files);
  } catch (error) {
    return res.status(400).json({ error: safeError(error) });
  }

  const files = { ...record.files, ...parsed.data.files };
  await markSessionRunning(record._id);

  try {
    const execution = await runSandboxTests({
      sessionId: record._id,
      sandboxId: record.sandboxId,
      workspaceDirectory: record.workspaceDirectory,
      challenge,
      files,
    });
    const result = parseTestRun({
      criteria: challenge.criteria,
      reportText: execution.reportText,
      command: execution.command,
    });
    await saveSessionRun(record._id, { files, result });
    await saveProgress(req.userId, challenge.id, files, result);
    let solveTimeMs = null;
    if (result.allPassed) {
      const progress = await database().collection("progress").findOne({ userId: req.userId, challengeId: challenge.id }, { projection: { stopwatch: 1 } });
      const stopwatch = progress?.stopwatch;
      if (stopwatch?.started) {
        const finalMs = (stopwatch.accumulatedMs || 0) + (stopwatch.runningSince ? Date.now() - stopwatch.runningSince : 0);
        if (finalMs > 0) {
          solveTimeMs = finalMs;
          // Freeze the clock at the solve time and record it on the account's
          // progress record — the admin "Avg time to solve" metric reads this.
          await database().collection("progress").updateOne(
            { userId: req.userId, challengeId: challenge.id },
            { $set: { solveTimeMs: finalMs, stopwatch: { accumulatedMs: finalMs, runningSince: null, started: true } } },
          );
        }
      }
    }
    return res.json({ ...result, solveTimeMs });
  } catch (error) {
    const message = safeError(error);
    const result = {
      phase: "infrastructure",
      exitCode: 1,
      stdout: "",
      stderr: message,
      diagnostics: [message],
      tests: challenge.criteria.map((criterion) => ({
        ...criterion,
        status: "not_run",
        durationMs: 0,
        error: null,
      })),
      summary: { passed: 0, failed: challenge.criteria.length, total: challenge.criteria.length },
      allPassed: false,
    };
    await saveSessionRun(record._id, { files, result });
    return res.status(502).json(result);
  }
});

app.delete("/api/sessions/:sessionId", async (req, res) => {
  const record = await getSessionRecord(req.params.sessionId);
  if (!record) return res.status(404).json({ error: "Session not found" });
  await destroySession(record);
  return res.status(204).end();
});

app.put("/api/sessions/:sessionId/files", async (req, res) => {
  const parsed = runTestsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "We couldn’t read those files. Please try saving again." });
  const record = await getSessionRecord(req.params.sessionId);
  if (!record) return res.status(404).json({ error: "Session not found" });
  if (record.status !== "ready") {
    return res.status(409).json({ error: `The sandbox is ${record.status}. Wait until it is ready before saving.` });
  }
  const challenge = await getChallenge(record.challengeId);
  if (!challenge) return res.status(410).json({ error: "Challenge content is unavailable" });
  try { assertEditableFiles(challenge, parsed.data.files); }
  catch { return res.status(400).json({ error: "Only editable project files can be saved." }); }
  const files = { ...record.files, ...parsed.data.files };
  try {
    const sync = await syncSandboxFiles({
      sandboxId: record.sandboxId,
      workspaceDirectory: record.workspaceDirectory,
      files: parsed.data.files,
      previewMode: challenge.previewMode,
    });
    await Promise.all([
      saveProgress(req.userId, record.challengeId, files),
      saveSessionFiles(record._id, files),
    ]);
    return res.json({
      message: sync.previewUpdated
        ? "Your code is saved and the preview is refreshed."
        : "Your code is saved to your account.",
      previewUpdated: sync.previewUpdated,
    });
  } catch (error) {
    return res.status(502).json({ error: safeError(error) });
  }
});

app.post("/api/sessions/:sessionId/end", async (req, res) => {
  const record = await getSessionRecord(req.params.sessionId);
  if (!record) return res.status(204).end();
  await destroySession(record);
  return res.status(204).end();
});


app.get("/api/admin/metrics", requireAccount, requireAdmin, async (_req, res) => {
  const db = database();
  const since7 = new Date(Date.now() - 7 * 864e5);
  const since30 = new Date(Date.now() - 30 * 864e5);
  const since12w = new Date(Date.now() - 12 * 7 * 864e5);
  const [totalUsers, dailySignups, weeklySignups, challengeStats, reportCounts, funnelViews, dailyTraffic, topPages, devices, countries, userActivity, anonymousJourney, acquisition, machineCodingActivity, premiumPaywallTotals, paidAccounts] = await Promise.all([
    db.collection("users").countDocuments({}),
    db.collection("users").aggregate([
      { $match: { createdAt: { $gte: since30 } } },
      { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]).toArray(),
    db.collection("users").aggregate([
      { $match: { createdAt: { $gte: since12w } } },
      { $group: { _id: { $dateToString: { format: "%G-W%V", date: "$createdAt" } }, count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]).toArray(),
    db.collection("progress").aggregate([
      { $group: {
        _id: "$challengeId",
        users: { $sum: 1 },
        attempts: { $sum: { $ifNull: ["$attempts", 0] } },
        started: { $sum: { $cond: [{ $eq: ["$attempted", true] }, 1, 0] } },
        solved: { $sum: { $cond: [{ $eq: ["$solved", true] }, 1, 0] } },
        avgSolveMs: { $avg: { $cond: [{ $and: [{ $eq: ["$solved", true] }, "$solveTimeMs"] }, "$solveTimeMs", { $cond: [{ $and: [{ $eq: ["$solved", true] }, "$solvedAt", "$startedAt"] }, { $subtract: ["$solvedAt", "$startedAt"] }, null] }] } },
      } },
    ]).toArray(),
    db.collection("challengeReports").aggregate([
      { $group: { _id: "$challengeId", reports: { $sum: 1 } } },
    ]).toArray(),
    eventsCollection().aggregate([
      { $match: { kind: { $in: ["challenge_view", "lab_open"] }, challengeId: { $ne: null } } },
      { $group: { _id: "$challengeId", viewers: { $addToSet: "$visitorId" } } },
      { $project: { _id: 1, viewers: { $size: "$viewers" } } },
    ]).toArray(),
    eventsCollection().aggregate([
      { $match: { kind: "pageview", createdAt: { $gte: since30 } } },
      { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, pageviews: { $sum: 1 }, visitors: { $addToSet: "$visitorId" } } },
      { $project: { _id: 1, pageviews: 1, visitors: { $size: "$visitors" } } },
      { $sort: { _id: 1 } },
    ]).toArray(),
    eventsCollection().aggregate([
      { $match: { kind: "pageview", createdAt: { $gte: since30 } } },
      { $group: { _id: "$path", pageviews: { $sum: 1 } } },
      { $sort: { pageviews: -1 } },
      { $limit: 10 },
    ]).toArray(),
    eventsCollection().aggregate([
      { $match: { kind: "pageview", createdAt: { $gte: since30 } } },
      { $group: { _id: "$device", pageviews: { $sum: 1 } } },
      { $sort: { pageviews: -1 } },
    ]).toArray(),
    eventsCollection().aggregate([
      { $match: { kind: "pageview", createdAt: { $gte: since30 } } },
      { $group: { _id: "$country", pageviews: { $sum: 1 } } },
      { $sort: { pageviews: -1 } },
      { $limit: 10 },
    ]).toArray(),
    db.collection("progress").aggregate([
      { $match: { updatedAt: { $gte: since30 } } },
      { $group: { _id: "$userId", latestActivity: { $max: "$updatedAt" }, activeDays: { $addToSet: { $dateToString: { format: "%Y-%m-%d", date: "$updatedAt" } } } } },
      { $project: { latestActivity: 1, activeDays: { $size: "$activeDays" } } },
    ]).toArray(),
    eventsCollection().aggregate([
      { $match: { createdAt: { $gte: since30 }, kind: { $in: ["pageview", "challenge_view", "lab_open"] } } },
      { $group: { _id: "$visitorId", paths: { $addToSet: "$path" }, kinds: { $addToSet: "$kind" } } },
    ]).toArray(),
    eventsCollection().aggregate([
      { $match: { kind: "pageview", createdAt: { $gte: since30 } } },
      { $group: { _id: { $ifNull: ["$referrerHost", "unknown"] }, visitors: { $addToSet: "$visitorId" }, pageviews: { $sum: 1 } } },
      { $project: { visitors: { $size: "$visitors" }, pageviews: 1 } },
      { $sort: { visitors: -1, pageviews: -1 } },
      { $limit: 10 },
    ]).toArray(),
    eventsCollection().aggregate([
      { $match: { kind: { $in: ["machine_coding_view", "machine_coding_paywall_open", "machine_coding_run", "machine_coding_complete"] }, createdAt: { $gte: since30 } } },
      { $group: { _id: { exerciseId: "$challengeId", kind: "$kind" }, visitors: { $addToSet: "$visitorId" }, events: { $sum: 1 } } },
    ]).toArray(),
    eventsCollection().aggregate([
      { $match: { kind: "machine_coding_paywall_open", createdAt: { $gte: since30 } } },
      { $group: { _id: "$visitorId", opens: { $sum: 1 } } },
      { $group: { _id: null, visitors: { $sum: 1 }, opens: { $sum: "$opens" } } },
      { $project: { _id: 0, visitors: 1, opens: 1 } },
    ]).toArray(),
    db.collection("users").countDocuments({ machineCodingLastPaymentAt: { $gte: since30 } }),
  ]);
  const stats = new Map(challengeStats.map((row) => [row._id, row]));
  const reportsBy = new Map(reportCounts.map((row) => [row._id, row.reports]));
  const viewsBy = new Map(funnelViews.map((row) => [row._id, row.viewers]));
  const activeAccounts7d = userActivity.filter((row) => new Date(row.latestActivity) >= since7).length;
  const activeAccounts30d = userActivity.length;
  const returningAccounts30d = userActivity.filter((row) => row.activeDays >= 2).length;
  const journeyCounts = {
    home: 0,
    challengeCatalog: 0,
    challengeOpened: 0,
    labOpened: 0,
  };
  for (const row of anonymousJourney) {
    if (row.paths.includes("/")) journeyCounts.home += 1;
    if (row.paths.includes("/challenges")) journeyCounts.challengeCatalog += 1;
    if (row.kinds.includes("challenge_view")) journeyCounts.challengeOpened += 1;
    if (row.kinds.includes("lab_open")) journeyCounts.labOpened += 1;
  }
  const machineCodingBy = new Map();
  for (const row of machineCodingActivity) {
    const exerciseId = row._id.exerciseId || "catalog";
    const entry = machineCodingBy.get(exerciseId) || { id: exerciseId, views: 0, viewers: 0, paywallOpens: 0, paywallVisitors: 0, runs: 0, runners: 0, completions: 0, completers: 0 };
    if (row._id.kind === "machine_coding_view") { entry.views = row.events; entry.viewers = row.visitors; }
    if (row._id.kind === "machine_coding_paywall_open") { entry.paywallOpens = row.events; entry.paywallVisitors = row.visitors; }
    if (row._id.kind === "machine_coding_run") { entry.runs = row.events; entry.runners = row.visitors; }
    if (row._id.kind === "machine_coding_complete") { entry.completions = row.events; entry.completers = row.visitors; }
    machineCodingBy.set(row._id.exerciseId, entry);
  }
  const challenges = listChallenges().map(({ id, title }) => {
    const stat = stats.get(id) || {};
    const viewers = viewsBy.get(id) || 0;
    const started = stat.started || 0;
    const solved = stat.solved || 0;
    return {
      id,
      title,
      viewers,
      started,
      solved,
      attempts: stat.attempts || 0,
      users: stat.users || 0,
      runRate: viewers ? Math.round((started / viewers) * 100) : null,
      solveRate: started ? Math.round((solved / started) * 100) : null,
      avgSolveMs: stat.avgSolveMs || null,
      reports: reportsBy.get(id) || 0,
    };
  });
  return res.set("Cache-Control", "no-store").json({
    generatedAt: new Date().toISOString(),
    growth: {
      totalUsers, dailySignups, weeklySignups,
      activeAccounts7d,
      activeAccounts30d,
      returningAccounts30d,
      accountsWithProgress: await db.collection("progress").distinct("userId").then((ids) => ids.length),
    },
    challenges,
    traffic: { dailyTraffic, topPages, devices, countries, acquisition, anonymousJourney: journeyCounts },
    machineCoding: [...machineCodingBy.values()],
    premiumInterest: {
      premiumExerciseViews: [...machineCodingBy.values()].filter((row) => ["movie-ticket-booking", "messaging-app"].includes(row.id)).reduce((sum, row) => sum + row.views, 0),
      paywallOpens: premiumPaywallTotals[0]?.opens || 0,
      paywallVisitors: premiumPaywallTotals[0]?.visitors || 0,
      paidAccounts,
      exercises: [...machineCodingBy.values()].filter((row) => ["movie-ticket-booking", "messaging-app"].includes(row.id)),
    },
  });
});

app.use("/api/sessions/:sessionId/coach", coachErrorHandler);
app.use((error, _req, res, _next) => {
  void _next;
  console.error(error);
  res.status(500).json({ error: "The request could not be completed" });
});

await connectSessionStore();
await setupAccounts();

const cleanupInterval = setInterval(async () => {
  const cutoff = new Date(Date.now() - config.sessionIdleMinutes * 60_000);
  const expired = await listExpiredSessions(cutoff).catch((error) => {
    console.error("Unable to scan for expired sessions", error);
    return [];
  });
  await Promise.allSettled(expired.map((record) => destroySession(record)));
}, 60_000);
cleanupInterval.unref();

const server = app.listen(config.port, "0.0.0.0", () => {
  console.log(`BrokenRepo orchestrator listening on ${config.port}`);
});

async function shutdown() {
  clearInterval(cleanupInterval);
  server.close();
  await terminalManager.closeAll();
  await closeSessionStore();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
