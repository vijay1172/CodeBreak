"use client";

import { useEffect, useRef, useState } from "react";
import { RefreshCw, RotateCcw, Square, ArrowDownToLine } from "lucide-react";
import { apiBaseUrl, jsonRequest, type SessionStatus } from "@/lib/brokenrepo-api";
import { TerminalScreen } from "@/lib/terminal-screen";

export function TerminalPanel({ sessionId, status, visible, dirty, onPullFiles }: {
  sessionId: string; status: SessionStatus; visible: boolean; dirty: boolean; onPullFiles: (files: Record<string, string>) => void;
}) {
  const [connection, setConnection] = useState("Waiting for sandbox");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [pulling, setPulling] = useState(false);
  const [snapshot, setSnapshot] = useState({ lines: [""], row: 0, column: 0 });
  const screen = useRef(new TerminalScreen());
  const viewport = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const queue = useRef("");
  const flush = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendRef = useRef<(data: string) => void>(() => {});
  const readyRef = useRef(false);
  const canType = status === "ready";
  const connected = connection === "Connected";
  const active = Boolean(sessionId) && (status === "ready" || status === "running");

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let sending = false;
    let observer: ResizeObserver | undefined;
    let sizeTimer: ReturnType<typeof setTimeout>;
    let lastSize = "";
    const source = new EventSource(`${apiBaseUrl}/sessions/${sessionId}/terminal/stream`);
    const starting = requestAnimationFrame(() => { if (!disposed) { setConnection("Connecting…"); setError(""); } });
    readyRef.current = false;
    screen.current.reset();
    const paint = () => setSnapshot({ lines: screen.current.textLines(), row: screen.current.row, column: screen.current.column });
    async function send() {
      flush.current = null;
      if (disposed || sending || !queue.current || !readyRef.current) return;
      sending = true;
      const data = queue.current.slice(0, 8192);
      queue.current = queue.current.slice(data.length);
      try { await jsonRequest(`/sessions/${sessionId}/terminal/input`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data }) }); }
      catch (reason) { if (!disposed) { queue.current = ""; readyRef.current = false; source.close(); setConnection("Disconnected"); setError(reason instanceof Error ? reason.message : "Terminal input failed. Reconnect to continue."); } }
      finally { sending = false; if (!disposed && queue.current && readyRef.current) flush.current = setTimeout(send, 80); }
    }
    sendRef.current = (data) => { if (!readyRef.current) return; if (queue.current.length + data.length > 32768) { setError("That paste is too large. Send less than 32 KB at a time."); return; } queue.current += data; if (!flush.current && !sending) flush.current = setTimeout(send, 80); };
    const resize = () => {
      const element = viewport.current;
      if (!element || !element.clientWidth || !element.clientHeight || !readyRef.current) return;
      const cols = Math.max(20, Math.min(300, Math.floor((element.clientWidth - 24) / 7.8)));
      const rows = Math.max(4, Math.min(100, Math.floor((element.clientHeight - 20) / 19)));
      const key = `${cols}:${rows}`;
      if (key === lastSize) return;
      screen.current.columns = cols; screen.current.rows = rows; lastSize = key;
      void jsonRequest(`/sessions/${sessionId}/terminal/resize`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cols, rows }) }).catch(() => { lastSize = ""; });
    };
    source.addEventListener("reset", () => { screen.current.reset(); paint(); });
    source.addEventListener("output", (event) => {
      const element = viewport.current;
      const atBottom = !element || element.scrollHeight - element.scrollTop - element.clientHeight < 45;
      try { const payload = JSON.parse(event.data); if (typeof payload.data !== "string") return; screen.current.write(payload.data); paint(); if (atBottom) requestAnimationFrame(() => { if (!disposed && element) element.scrollTop = element.scrollHeight; }); } catch { /* Ignore malformed stream frames. */ }
    });
    source.addEventListener("ready", () => { readyRef.current = true; setConnection("Connected"); setError(""); resize(); });
    const end = (message: string) => { readyRef.current = false; queue.current = ""; source.close(); setConnection("Disconnected"); setError(message); };
    source.addEventListener("exit", () => end("Shell exited. Reconnect to start a new shell."));
    source.addEventListener("terminal-error", (event) => { try { end(JSON.parse(event.data).message); } catch { end("Terminal disconnected."); } });
    source.onerror = () => { readyRef.current = false; queue.current = ""; setConnection(source.readyState === EventSource.CLOSED ? "Disconnected" : "Reconnecting…"); if (source.readyState === EventSource.CLOSED) setError("Couldn’t open the terminal. Reconnect when the sandbox is ready."); };
    if (viewport.current) { observer = new ResizeObserver(() => { clearTimeout(sizeTimer); sizeTimer = setTimeout(resize, 200); }); observer.observe(viewport.current); }
    return () => { disposed = true; cancelAnimationFrame(starting); readyRef.current = false; source.close(); observer?.disconnect(); clearTimeout(sizeTimer); if (flush.current) clearTimeout(flush.current); flush.current = null; queue.current = ""; sendRef.current = () => {}; };
  }, [sessionId, active, revision]);

  async function pull() {
    setPulling(true); setError("");
    try { const result = await jsonRequest<{ files: Record<string, string> }>(`/sessions/${sessionId}/terminal/files`); onPullFiles(result.files); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Couldn’t sync the project files."); }
    finally { setPulling(false); }
  }

  const { lines, row, column } = snapshot;
  return <div className="terminal-panel">
    <div className="terminal-toolbar"><span className={connected ? "terminal-connected" : ""}><span className="coach-status-dot"/>{active ? connection : "Waiting for sandbox"}</span><div><button disabled={!canType || !connected} title="Interrupt (Ctrl+C)" aria-label="Interrupt terminal command" onClick={() => sendRef.current("\x03")}><Square size={13}/></button><button title="Clear terminal display" aria-label="Clear terminal display" onClick={() => { screen.current.reset(); setSnapshot({ lines: [""], row: 0, column: 0 }); }}><RotateCcw size={13}/></button><button disabled={!active} title="Reconnect terminal" aria-label="Reconnect terminal" onClick={() => setRevision((n) => n + 1)}><RefreshCw size={13}/></button><button disabled={!canType || dirty || pulling} title={dirty ? "Save your editor changes before pulling terminal edits" : "Pull editable project files from the sandbox into the editor"} onClick={pull}><ArrowDownToLine size={13}/>{pulling ? "Syncing…" : "Pull terminal edits"}</button></div></div>
    <div ref={viewport} className="terminal-viewport" onClick={() => inputRef.current?.focus()}>
      <pre className="terminal-screen" aria-label="Terminal output">{lines.map((line, index) => <span className="terminal-line" key={index}>{index === row && connected ? <>{line.slice(0, column).padEnd(column, " ")}<span className="terminal-cursor">{line[column] || " "}</span>{line.slice(column + 1)}</> : line || " "}{"\n"}</span>)}</pre>
    </div>
    {error && <p className="terminal-error" role="alert">{error}</p>}
    <div className="terminal-input-row"><span aria-hidden="true">❯</span><textarea ref={inputRef} aria-label="Terminal input" rows={1} disabled={!canType || !connected} placeholder={status === "running" ? "Tests are running…" : connected ? "Type here · Enter to run · Esc to leave terminal" : "Terminal connects when your sandbox is ready"} spellCheck={false} autoCapitalize="off" autoComplete="off" onChange={(event) => { if (!(event.nativeEvent as InputEvent).isComposing) { sendRef.current(event.target.value); event.target.value = ""; } }} onCompositionEnd={(event) => { sendRef.current(event.currentTarget.value); event.currentTarget.value = ""; }} onPaste={(event) => { event.preventDefault(); sendRef.current(event.clipboardData.getData("text").replace(/\r?\n/g, "\r")); }} onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.metaKey) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); document.getElementById("right-terminal-tab")?.focus(); return; }
      const keys: Record<string, string> = { Enter: "\r", Backspace: "\x7f", Tab: "\t", ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D", Home: "\x1b[H", End: "\x1b[F", Delete: "\x1b[3~" };
      const data = event.ctrlKey && /^[a-z]$/i.test(event.key) ? String.fromCharCode(event.key.toUpperCase().charCodeAt(0) - 64) : keys[event.key];
      if (data) { event.preventDefault(); sendRef.current(data); }
    }}/></div>
    <p className="terminal-note">Commands use saved sandbox files. Save editor changes first; pull terminal edits before saving or running tests.</p>
    {visible && <span className="sr-only">Interactive sandbox shell. Use Escape to leave terminal input.</span>}
  </div>;
}
