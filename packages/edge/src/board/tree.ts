// The session tree of the board, derived from `lineage.parent` alone
// (session-board-v1 "Lineage"; session-lineage-work-v2 "Derived root and depth").
// Root and depth are not stored or projected: a reader follows `parent` between
// records. Identity is `(session_id, session_created_at)`; the machine only
// picks between two records that share an identity.

/** Steps a parent walk takes before it stops, so a cycle cannot hang a reader. */
export const MAX_PARENT_STEPS = 64;

export interface BoardParentRef {
  readonly machine: string;
  readonly session_id: string;
  readonly session_created_at: string;
}

export interface BoardTreeNode {
  readonly machine: string;
  readonly session_id: string;
  readonly created_at: string;
  /** Only an explicit coordinator role on a known v2 root starts a tree. */
  readonly coordinator?: boolean;
  /** The recorded parent; null for a root and for a session without lineage. */
  readonly parent: BoardParentRef | null;
}

export type ChainEnd =
  /** The topmost node has no parent. */
  | { readonly kind: "root" }
  /** The topmost node names a parent that is not among the nodes. */
  | { readonly kind: "unresolved"; readonly parent: BoardParentRef }
  /** A cycle, or more than MAX_PARENT_STEPS steps. */
  | { readonly kind: "limit" };

export interface ParentChain<T extends BoardTreeNode> {
  /** The node itself first, then each ancestor that resolved. */
  readonly nodes: readonly T[];
  readonly end: ChainEnd;
}

export function coordinatorTree(chain: ParentChain<BoardTreeNode>): { coordinator_tree?: { depth: number } } {
  return chain.end.kind === "root" && chain.nodes.at(-1)?.coordinator
    ? { coordinator_tree: { depth: chain.nodes.length - 1 } } : {};
}

const identity = (sessionId: string, createdAt: string): string => JSON.stringify([sessionId, createdAt]);

export class BoardTree<T extends BoardTreeNode> {
  readonly #byIdentity = new Map<string, T[]>();
  readonly #ids = new Set<string>();

  constructor(nodes: Iterable<T>) {
    for (const node of nodes) {
      const key = identity(node.session_id, node.created_at);
      this.#byIdentity.set(key, [...(this.#byIdentity.get(key) ?? []), node]);
      this.#ids.add(node.session_id);
    }
  }

  /** Whether any node carries this session id, whatever its creation. */
  hasSessionId(sessionId: string): boolean {
    return this.#ids.has(sessionId);
  }

  /** The node a reference names: same id and creation, preferring its machine hint when several share them. */
  resolve(ref: BoardParentRef): T | undefined {
    const candidates = this.#byIdentity.get(identity(ref.session_id, ref.session_created_at));
    if (!candidates) return undefined;
    return candidates.find((node) => node.machine === ref.machine) ?? (candidates.length === 1 ? candidates[0] : undefined);
  }

  chain(start: T): ParentChain<T> {
    const nodes: T[] = [start];
    const seen = new Set<T>(nodes);
    let node = start;
    while (node.parent !== null) {
      const next = this.resolve(node.parent);
      if (next === undefined) return { nodes, end: { kind: "unresolved", parent: node.parent } };
      if (seen.has(next) || nodes.length > MAX_PARENT_STEPS) return { nodes, end: { kind: "limit" } };
      seen.add(next);
      nodes.push(next);
      node = next;
    }
    return { nodes, end: { kind: "root" } };
  }

  /**
   * Whether `start`'s chain reaches a session with this id. When no node carries
   * the id (its root runs outside the view), the parent reference that ends the
   * chain may name it. `machines` limits which machine may hold the root.
   */
  reaches(start: T, rootId: string, machines?: readonly string[]): boolean {
    const allowed = (machine: string) => machines === undefined || machines.includes(machine);
    const { nodes, end } = this.chain(start);
    if (nodes.some((node) => node.session_id === rootId && allowed(node.machine))) return true;
    return end.kind === "unresolved" && !this.hasSessionId(rootId)
      && end.parent.session_id === rootId && allowed(end.parent.machine);
  }
}
