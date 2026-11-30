import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// #785: every pane that shows shared replies hands them the conversation's older cursor,
// so the modal live panel retires replies consumed before its newest page like the others.
for (const pane of ["LiveConversationPanel", "SessionConversationPane", "PhoneConversationPane"]) {
  test(`${pane} gives shared replies the older history cursor`, () => {
    const source = readFileSync(new URL(`../src/${pane}.tsx`, import.meta.url), "utf8");
    const prop = /<SharedOutgoingReplies[^>]*older=\{([^}]*)\}/.exec(source)?.[1] ?? "";
    for (const field of ["machine: conversation.session.machine", "historyId: conversation.session.id", "cursor: conversation.olderCursor"]) assert.ok(prop.includes(field), `${pane} passes ${field}`);
  });
}
