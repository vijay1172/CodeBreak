import test from "node:test";
import assert from "node:assert/strict";
import { TerminalScreen } from "../lib/terminal-screen.ts";

test("PTY renderer handles shell echo, CR progress, backspace, line erase, and split escapes", () => {
  const screen = new TerminalScreen();
  screen.write("$ pwd\r\n/workspace\r\n$ ");
  assert.deepEqual(screen.textLines(), ["$ pwd", "/workspace", "$ "]);
  screen.write("abc\b \bZ");
  assert.equal(screen.textLines()[2], "$ abZ");
  screen.write("\r\x1b["); screen.write("2K$ next");
  assert.equal(screen.textLines()[2], "$ next");
  screen.write("\r\x1b[32m$ done\x1b[0m\x1b[K");
  assert.equal(screen.textLines()[2], "$ done");
});

test("terminal output remains inert text and OSC metadata is discarded", () => {
  const screen = new TerminalScreen();
  screen.write("\x1b]0;injected title"); screen.write("\x07<img src=x onerror=alert(1)>");
  assert.equal(screen.textLines()[0], "<img src=x onerror=alert(1)>");
  screen.write("\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\");
  assert.match(screen.textLines()[0], /link$/);
  assert.doesNotMatch(screen.textLines()[0], /https:/);
});

test("scrollback is bounded and clear resets output", () => {
  const screen = new TerminalScreen();
  screen.write("row\r\n".repeat(5000));
  assert.equal(screen.lines.length, 2000);
  assert.equal(screen.row, 1999);
  screen.reset();
  assert.deepEqual(screen.textLines(), [""]);
});
