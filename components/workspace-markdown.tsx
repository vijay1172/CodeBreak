import { Fragment, type ReactNode } from "react";

function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, index) => part.startsWith("`") ? <code key={index}>{part.slice(1, -1)}</code> : part.startsWith("**") ? <strong key={index}>{part.slice(2, -2)}</strong> : part);
}

// Render project documentation as React text; raw HTML is never executed.
export function WorkspaceMarkdown({ content }: { content: string }) {
  const lines = content.split("\n");
  const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (line.startsWith("```")) { const start = ++i; while (i < lines.length && !lines[i].startsWith("```")) i++; blocks.push(<pre key={start}><code>{lines.slice(start, i).join("\n")}</code></pre>); i++; continue; }
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
      const start = i;
      const headers = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|")) { rows.push(cells(lines[i])); i++; }
      blocks.push(<div className="ide-document-table" key={start}><table><thead><tr>{headers.map((header, index) => <th key={index}>{inline(header)}</th>)}</tr></thead><tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{inline(cell)}</td>)}</tr>)}</tbody></table></div>);
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)/.exec(line);
    if (heading) { const text = inline(heading[2]); blocks.push(heading[1].length === 1 ? <h1 key={i}>{text}</h1> : heading[1].length === 2 ? <h2 key={i}>{text}</h2> : <h3 key={i}>{text}</h3>); i++; continue; }
    if (/^\s*[-*]\s+/.test(line)) { const start = i; const items = []; while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) items.push(<li key={i}>{inline(lines[i++].replace(/^\s*[-*]\s+/, ""))}</li>); blocks.push(<ul key={start}>{items}</ul>); continue; }
    if (/^\s*\d+\.\s+/.test(line)) { const start = i; const items = []; while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) items.push(<li key={i}>{inline(lines[i++].replace(/^\s*\d+\.\s+/, ""))}</li>); blocks.push(<ol key={start}>{items}</ol>); continue; }
    if (/^\s*([-*_])\1\1+\s*$/.test(line)) blocks.push(<hr key={i}/>);
    else if (line.trim()) blocks.push(<p key={i}>{inline(line)}</p>);
    i++;
  }
  return <article className="ide-document">{blocks.map((block, i) => <Fragment key={i}>{block}</Fragment>)}</article>;
}
