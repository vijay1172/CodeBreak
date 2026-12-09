// Small text terminal renderer. Shell editing/history/completion run in the real
// remote PTY. Never interpret terminal output as HTML or clickable commands.
export class TerminalScreen {
  lines: string[][] = [[]];
  row = 0;
  column = 0;
  private pending = "";
  private saved = [0, 0];
  columns: number;
  rows: number;
  constructor(columns = 100, rows = 20) { this.columns = columns; this.rows = rows; }
  reset() { this.lines = [[]]; this.row = this.column = 0; this.pending = ""; }
  write(chunk: string) {
    const value = this.pending + chunk;
    this.pending = "";
    for (let i = 0; i < value.length;) {
      const char = value[i];
      if (char === "\x1b") {
        const rest = value.slice(i);
        if (rest.length < 2) { this.pending = rest; break; }
        if (rest[1] === "]") {
          const end = rest.slice(2).search(/\x07|\x1b\\/);
          if (end < 0) { this.pending = rest.slice(0, 8192); break; }
          const at = i + 2 + end; i = at + (value[at] === "\x07" ? 1 : 2); continue;
        }
        if (rest[1] === "[") {
          const sequence = /^\x1b\[([\x30-\x3f]*)([\x20-\x2f]*)([\x40-\x7e])/.exec(rest);
          if (!sequence) { if (rest.length < 128) { this.pending = rest; break; } i += 2; continue; }
          const [full, parameters, , command] = sequence;
          const params = parameters.replace(/^[?>!]/, "").split(";").map((n) => Number(n) || 0);
          const n = params[0] || 1;
          const top = Math.max(0, this.lines.length - this.rows);
          if (command === "A") this.row = Math.max(top, this.row - n);
          if (command === "B") this.row = Math.min(top + this.rows - 1, this.row + n);
          if (command === "C") this.column = Math.min(this.columns - 1, this.column + n);
          if (command === "D") this.column = Math.max(0, this.column - n);
          if (command === "G") this.column = Math.min(this.columns - 1, n - 1);
          if (command === "H" || command === "f") { this.row = top + Math.min(this.rows - 1, n - 1); this.column = Math.min(this.columns - 1, (params[1] || 1) - 1); }
          if (command === "J" && (params[0] === 2 || params[0] === 3)) { this.lines = [[]]; this.row = 0; }
          if (command === "J" && params[0] === 0) { this.lines.splice(this.row + 1); this.line().splice(this.column); }
          if (command === "K") {
            if (params[0] === 2) this.lines[this.row] = [];
            else if (params[0] === 1) for (let col = 0; col <= this.column; col++) this.line()[col] = " ";
            else this.line().splice(this.column);
          }
          if (command === "P") this.line().splice(this.column, n);
          if (command === "s") this.saved = [this.row, this.column];
          if (command === "u") [this.row, this.column] = this.saved;
          // SGR colors and terminal mode switches are deliberately text-only.
          i += full.length; continue;
        }
        if (rest[1] === "7") this.saved = [this.row, this.column];
        if (rest[1] === "8") [this.row, this.column] = this.saved;
        i += 2; continue;
      }
      if (char === "\r") this.column = 0;
      else if (char === "\n") { this.row++; this.line(); }
      else if (char === "\b") this.column = Math.max(0, this.column - 1);
      else if (char === "\t") this.column = Math.min(this.columns - 1, (Math.floor(this.column / 8) + 1) * 8);
      else if (char >= " " && char !== "\x7f") {
        if (this.column >= this.columns) { this.row++; this.column = 0; }
        const codepoint = String.fromCodePoint(value.codePointAt(i)!);
        this.line()[this.column++] = codepoint;
        i += codepoint.length; continue;
      }
      i++;
    }
    if (this.lines.length > 2000) { const remove = this.lines.length - 2000; this.lines.splice(0, remove); this.row = Math.max(0, this.row - remove); }
  }
  private line() { while (this.lines.length <= this.row) this.lines.push([]); return this.lines[this.row]; }
  textLines() { return this.lines.map((line) => Array.from({ length: line.length }, (_, i) => line[i] || " ").join("")); }
}
