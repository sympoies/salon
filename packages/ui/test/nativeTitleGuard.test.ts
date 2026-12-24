import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

interface Allowed { readonly file: string; readonly tag: string; readonly reason: string; readonly count?: number /* occurrences of this tag in the file; defaults to 1 */ }

// Every JSX `title=` in packages/ui/src must be listed. Everything else uses `tooltip=` or `useTooltip`.
const ALLOWED: readonly Allowed[] = [
  { file: "MessageMarkdown.tsx", tag: "a", reason: "author-supplied markdown link title, not UI chrome" },
  { file: "MobileSessionList.tsx", tag: "SessionWorkRefs", reason: "component data prop that never reaches the DOM" },
  { file: "SessionSlot.tsx", tag: "SessionWorkRefs", reason: "component data prop that never reaches the DOM" },
  { file: "SessionAccountBadge.tsx", tag: "span", count: 2, reason: "purpose-built popover kept by #1073" },
  { file: "SessionActivityPopover.tsx", tag: "button", count: 2, reason: "purpose-built popover kept by #1073" },
  { file: "SessionActivityPopover.tsx", tag: "span", reason: "purpose-built popover kept by #1073" },
];

const srcDir = fileURLToPath(new URL("../src/", import.meta.url));

function occurrences(): Map<string, number> {
  const found = new Map<string, number>();
  for (const name of readdirSync(srcDir).filter((f) => f.endsWith(".tsx"))) {
    const text = readFileSync(srcDir + name, "utf8");
    for (const match of text.matchAll(/\btitle=[{"]/g)) {
      const tagStart = text.lastIndexOf("<", match.index);
      const tag = /^<([A-Za-z][\w.]*)/.exec(text.slice(tagStart))?.[1] ?? "?";
      const key = `${name}|${tag}`;
      found.set(key, (found.get(key) ?? 0) + 1);
    }
  }
  return found;
}

test("every remaining native title is allowlisted with a reason and an exact count", () => {
  const found = occurrences();
  const allowed = new Map(ALLOWED.map((a) => [`${a.file}|${a.tag}`, a]));
  const unlisted = [...found].filter(([key]) => !allowed.has(key)).map(([key, n]) => `${key} x${n}`);
  assert.deepEqual(unlisted, [], "native title= left on a UI element; use tooltip= / useTooltip or allowlist with a reason");
  for (const entry of ALLOWED) {
    assert.ok(entry.reason.length > 0);
    const key = `${entry.file}|${entry.tag}`;
    assert.ok(found.has(key), `stale allowlist entry ${entry.file} ${entry.tag}`);
    assert.equal(found.get(key), entry.count ?? 1, `${key}: a native title= was added or removed; update the entry count`);
  }
});
