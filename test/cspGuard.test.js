/**
 * CSP guard: the site runs helmet's default Content-Security-Policy
 * (script-src 'self'), which silently blocks INLINE event handlers in
 * served HTML — a button with onclick="..." renders fine and does nothing
 * when clicked. That exact bug shipped once (the QR review-card Print
 * button, fixed in PR #113 by wiring it from an external script).
 *
 * This test scans every template string source under src/ for inline
 * event-handler attributes and javascript: hrefs, and fails with the
 * file + line if any new one appears. Wire interactivity from external
 * .js files in public/ instead (script-src 'self' allows those).
 *
 * Known pre-existing occurrences are pinned in ALLOWLIST below — narrow
 * (exact file + exact attribute text) and each with a reason. Do not add
 * new entries casually; prefer fixing the handler properly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(repoRoot, "src");

// Whitespace before "on<event>" so JS property assignments in real code
// (el.onclick = fn) do NOT match — only HTML attributes in templates do.
const HANDLER_RE = /\son(click|dblclick|load|error|submit|change|input|keydown|keyup|mouseover|focus|blur)\s*=/i;
const JAVASCRIPT_HREF_RE = /href\s*=\s*["']\s*javascript:/i;

const ALLOWLIST = [
  {
    file: "src/views/shell.js",
    pattern: /onload="this\.media='all'"/,
    reason:
      "Async Google Fonts stylesheet swap (media=print + onload trick). Also dead under CSP — fonts fall back gracefully; changing the font-loading strategy is a separate decision."
  },
  {
    file: "src/views/verticalPages.js",
    pattern: /onload="this\.media='all'"/,
    reason: "Same async Google Fonts stylesheet swap as shell.js."
  },
  {
    file: "src/index.js",
    pattern: /onload="this\.media='all'"/,
    reason: "Same async Google Fonts stylesheet swap, in the inline page templates."
  }
];

function* walkJs(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkJs(full);
    else if (entry.isFile() && entry.name.endsWith(".js")) yield full;
  }
}

test("guard: no inline event handlers or javascript: hrefs in src/ templates (CSP)", () => {
  const violations = [];
  for (const file of walkJs(srcDir)) {
    const rel = path.relative(repoRoot, file);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((line, idx) => {
      if (!HANDLER_RE.test(line) && !JAVASCRIPT_HREF_RE.test(line)) return;
      const allowed = ALLOWLIST.some((a) => a.file === rel && a.pattern.test(line));
      if (!allowed) {
        violations.push(`${rel}:${idx + 1}: ${line.trim().slice(0, 140)}`);
      }
    });
  }
  assert.deepEqual(
    violations,
    [],
    "Inline event handlers are silently blocked by the site's CSP (helmet script-src 'self') — " +
      "the element renders but its handler never runs. Wire the behavior from an external script in public/ instead:\n" +
      violations.join("\n")
  );
});

test("guard: allowlist stays honest — every entry still matches its file", () => {
  for (const entry of ALLOWLIST) {
    const content = fs.readFileSync(path.join(repoRoot, entry.file), "utf8");
    assert.ok(
      entry.pattern.test(content),
      `Allowlist entry for ${entry.file} (${entry.pattern}) no longer matches — the handler is gone, remove the entry.`
    );
  }
});
