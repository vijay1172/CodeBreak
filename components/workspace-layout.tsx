"use client";

import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Files, GitBranch, MessageCircle, PanelLeftClose, X } from "lucide-react";

export function WorkspaceLayout({ sidebar, editor, rightPanel, bottomPanel, changes, title }: {
  sidebar: ReactNode; editor: ReactNode; rightPanel: ReactNode; bottomPanel: ReactNode; changes: ReactNode; title: string;
}) {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [showChanges, setShowChanges] = useState(false);
  const [coachOpen, setCoachOpen] = useState(true);
  const [bottomHeight, setBottomHeight] = useState(280);
  const [coachWidth, setCoachWidth] = useState(350);
  const shellRef = useRef<HTMLDivElement>(null);
  const centerRef = useRef<HTMLDivElement>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const coachButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") { event.preventDefault(); setSidebarOpen((open) => !open); }
    };
    window.addEventListener("keydown", shortcut);
    return () => { window.removeEventListener("keydown", shortcut); cleanupRef.current?.(); };
  }, []);

  function resize(event: PointerEvent<HTMLDivElement>, axis: "bottom" | "coach") {
    if (event.button !== 0) return;
    event.preventDefault();
    cleanupRef.current?.();
    const bounds = (axis === "bottom" ? centerRef.current : shellRef.current)?.getBoundingClientRect();
    if (!bounds) return;
    const move = (pointer: globalThis.PointerEvent) => axis === "bottom"
      ? setBottomHeight(Math.max(160, Math.min(bounds.height - 225, bounds.bottom - pointer.clientY)))
      : setCoachWidth(Math.max(280, Math.min(bounds.width * .45, bounds.right - pointer.clientX)));
    const stop = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", stop); window.removeEventListener("pointercancel", stop); document.body.classList.remove("ide-is-resizing"); cleanupRef.current = null; };
    document.body.classList.add("ide-is-resizing");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, { once: true });
    window.addEventListener("pointercancel", stop, { once: true });
    cleanupRef.current = stop;
  }

  function keyboardResize(event: KeyboardEvent<HTMLDivElement>, axis: "bottom" | "coach") {
    const keys = axis === "bottom" ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const delta = event.key === keys[0] ? 20 : -20;
    if (axis === "bottom") setBottomHeight((height) => Math.max(160, Math.min((centerRef.current?.clientHeight || 714) - 225, height + delta)));
    else setCoachWidth((width) => Math.max(280, Math.min((shellRef.current?.clientWidth || 1200) * .45, width + delta)));
  }

  return <div ref={shellRef} className={`ide-workbench${sidebarOpen ? "" : " ide-explorer-closed"}${coachOpen ? "" : " ide-coach-closed"}`} style={{ "--ide-bottom-height": `${bottomHeight}px`, "--ide-coach-width": `${coachWidth}px` } as CSSProperties}>
    <nav className="ide-activity-bar" aria-label="Workspace panels">
      <button aria-label="Toggle project files" aria-pressed={sidebarOpen && !showChanges} title="Explorer (Cmd/Ctrl+B)" onClick={() => { setSidebarOpen((open) => !open || showChanges); setShowChanges(false); }}><Files size={21}/></button>
      <button aria-label="Show changed files" aria-pressed={sidebarOpen && showChanges} title="Changes" onClick={() => { setSidebarOpen(true); setShowChanges(true); }}><GitBranch size={21}/></button>
      <button ref={coachButton} aria-label="Toggle AI Coach" aria-expanded={coachOpen} aria-controls="debugging-coach-sidebar" title="AI Coach" onClick={() => setCoachOpen((open) => !open)}><MessageCircle size={21}/></button>
    </nav>
    <aside className="ide-explorer" hidden={!sidebarOpen} aria-label="Project explorer"><div className="ide-panel-heading"><h2>{showChanges ? "Changes" : "Explorer"}</h2><button aria-label="Hide project files" onClick={() => setSidebarOpen(false)}><PanelLeftClose size={15}/></button></div><div className="ide-project-name" title={title}>{title}</div><div className="ide-explorer-content">{showChanges ? changes : sidebar}</div>{!showChanges && <details className="ide-changes" open><summary>Changes</summary>{changes}</details>}</aside>
    <div className="ide-center" ref={centerRef}><div className="ide-editor-area">{editor}</div><div className="ide-bottom-resize" role="separator" tabIndex={0} aria-label="Resize terminal panel" aria-orientation="horizontal" aria-valuemin={160} aria-valuemax={Math.max(494, bottomHeight)} aria-valuenow={bottomHeight} onPointerDown={(event) => resize(event, "bottom")} onKeyDown={(event) => keyboardResize(event, "bottom")} onDoubleClick={() => setBottomHeight(280)}/><section className="ide-bottom" aria-label="Runtime tools">{bottomPanel}</section></div>
    <aside id="debugging-coach-sidebar" className="ide-coach" hidden={!coachOpen} aria-label="AI Debugging Coach" onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); setCoachOpen(false); coachButton.current?.focus(); } }}><div className="ide-coach-resize" role="separator" tabIndex={0} aria-label="Resize AI Coach" aria-orientation="vertical" aria-valuemin={280} aria-valuemax={Math.max(720, coachWidth)} aria-valuenow={coachWidth} onPointerDown={(event) => resize(event, "coach")} onKeyDown={(event) => keyboardResize(event, "coach")} onDoubleClick={() => setCoachWidth(350)}/><div className="ide-panel-heading"><h2><MessageCircle size={15}/> AI Coach</h2><button aria-label="Close AI Coach" title="Close (Esc)" onClick={() => { setCoachOpen(false); coachButton.current?.focus(); }}><X size={17}/></button></div>{rightPanel}</aside>
    <div className="ide-statusbar"><span><GitBranch size={12}/> Workspace</span><span>{title}</span><span>BrokenRepo</span></div>
  </div>;
}
