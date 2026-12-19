import { strict as assert } from "node:assert";
import { test } from "node:test";
import { BoardTree, MAX_PARENT_STEPS, type BoardTreeNode } from "../src/board/tree.ts";

const AT = "2030-01-01T00:00:00Z";
const node = (id: string, parent: string | null, machine = "host-a", parentMachine = machine, parentAt = AT): BoardTreeNode => ({
  machine, session_id: id, created_at: AT,
  parent: parent === null ? null : { machine: parentMachine, session_id: parent, session_created_at: parentAt },
});
const ids = (nodes: readonly BoardTreeNode[]) => nodes.map((entry) => entry.session_id);

test("a chain ends at a root, or at a parent that is not among the nodes", () => {
  const tree = new BoardTree([node("a", null), node("b", "a"), node("c", "b"), node("d", "gone")]);
  assert.deepEqual(ids(tree.chain(tree.resolve({ machine: "host-a", session_id: "c", session_created_at: AT })!).nodes), ["c", "b", "a"]);
  assert.equal(tree.chain(tree.resolve({ machine: "host-a", session_id: "c", session_created_at: AT })!).end.kind, "root");
  const orphan = tree.chain(tree.resolve({ machine: "host-a", session_id: "d", session_created_at: AT })!);
  assert.equal(orphan.end.kind, "unresolved");
});

test("a self-parent and a two-node cycle end as limit instead of looping", () => {
  const tree = new BoardTree([node("self", "self"), node("x", "y"), node("y", "x")]);
  for (const id of ["self", "x"]) {
    assert.equal(tree.chain(tree.resolve({ machine: "host-a", session_id: id, session_created_at: AT })!).end.kind, "limit", id);
  }
});

test("a walk of 64 steps reaches the root and one of 65 does not", () => {
  const build = (length: number) => {
    const nodes = Array.from({ length }, (_, i) => node(`n${i}`, i === length - 1 ? null : `n${i + 1}`));
    return new BoardTree(nodes);
  };
  const first = (tree: BoardTree<BoardTreeNode>) => tree.resolve({ machine: "host-a", session_id: "n0", session_created_at: AT })!;
  assert.equal(MAX_PARENT_STEPS, 64);
  assert.equal(build(MAX_PARENT_STEPS + 1).chain(first(build(MAX_PARENT_STEPS + 1))).end.kind, "root");
  const long = build(MAX_PARENT_STEPS + 2);
  assert.equal(long.chain(first(long)).end.kind, "limit");
});

test("the machine only chooses between nodes that share an identity", () => {
  const tree = new BoardTree([node("p", null, "host-a"), node("p", null, "host-b"), node("k", "p", "host-a", "host-b")]);
  assert.equal(tree.resolve({ machine: "host-b", session_id: "p", session_created_at: AT })?.machine, "host-b");
  assert.equal(tree.resolve({ machine: "host-c", session_id: "p", session_created_at: AT }), undefined, "two candidates and no matching hint");
  const single = new BoardTree([node("p", null, "host-a")]);
  assert.equal(single.resolve({ machine: "host-z", session_id: "p", session_created_at: AT })?.machine, "host-a", "a lone candidate is found whatever the hint");
  assert.equal(single.resolve({ machine: "host-a", session_id: "p", session_created_at: "2031-01-01T00:00:00Z" }), undefined, "another creation is another session");
});
