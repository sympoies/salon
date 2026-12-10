import { strict as assert } from "node:assert";
import { test } from "node:test";
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { loadThinkingBlockMode, parseThinkingBlockMode, saveThinkingBlockMode, THINKING_COLLAPSE_THRESHOLD, useThinkingBlockMode } from "../src/thinkingBlockPreference.ts";
import { setPrincipalStorageNamespace, type StorageLike } from "../src/storage.ts";

function Probe() {
  return createElement("output", null, useThinkingBlockMode());
}

function memoryStorage(): StorageLike & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

async function withSubscribers(namespace: string | null, run: (state: {
  read(): string;
  setNamespace(id: string | null): void;
  remount(): Promise<void>;
  storage: StorageLike & { values: Map<string, string> };
}) => Promise<void>) {
  const window = new Window({ url: "http://localhost" });
  const previous = {
    window: globalThis.window, document: globalThis.document,
    Event: globalThis.Event, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.assign(globalThis, { window, document: window.document, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true });
  const storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
  setPrincipalStorageNamespace(namespace);
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  let generation = 0;
  const remount = async () => {
    await act(async () => root.render(createElement(Fragment, { key: ++generation }, createElement(Probe), createElement(Probe))));
  };
  try {
    await remount();
    await run({ read: () => container.textContent, setNamespace: setPrincipalStorageNamespace, remount, storage });
  } finally {
    await act(async () => root.unmount());
    setPrincipalStorageNamespace(null);
    Object.assign(globalThis, previous);
    if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
    await window.happyDOM.close();
  }
}

test("the device default is Collapse long at the fixed 300-character threshold", () => {
  assert.equal(THINKING_COLLAPSE_THRESHOLD, 300, "the threshold is a fixed constant shown in settings");
  assert.equal(loadThinkingBlockMode(memoryStorage()), "collapse-long", "empty storage uses the default");
  assert.equal(loadThinkingBlockMode(undefined), "collapse-long", "no storage at all uses the default");
});

test("parse maps every stored value, falling back to the default for unknown ones", () => {
  assert.equal(parseThinkingBlockMode("expanded"), "expanded");
  assert.equal(parseThinkingBlockMode("collapse-long"), "collapse-long");
  assert.equal(parseThinkingBlockMode("collapsed"), "collapsed");
  assert.equal(parseThinkingBlockMode("not-a-mode"), "collapse-long");
  assert.equal(parseThinkingBlockMode(""), "collapse-long");
  assert.equal(parseThinkingBlockMode(null), "collapse-long");
  assert.equal(parseThinkingBlockMode(undefined), "collapse-long");
});

test("every mode round-trips through explicit device storage under the raw key", () => {
  const storage = memoryStorage();
  for (const mode of ["expanded", "collapse-long", "collapsed"] as const) {
    assert.equal(saveThinkingBlockMode(mode, storage), true);
    assert.equal(loadThinkingBlockMode(storage), mode, `${mode} round-trips`);
    assert.equal(storage.values.get("ac.thinkingBlocks"), mode);
  }
});

test("every mounted view follows the device choice immediately without a reload", async () => {
  await withSubscribers(null, async ({ read, remount, storage }) => {
    assert.equal(read(), "collapse-longcollapse-long", "both subscribers start on the default");
    await act(async () => saveThinkingBlockMode("expanded"));
    assert.equal(read(), "expandedexpanded", "saving notifies every subscriber");
    assert.equal(storage.values.get("ac.thinkingBlocks"), "expanded");
    await remount();
    assert.equal(read(), "expandedexpanded", "a fresh view reads the stored choice");
    await act(async () => saveThinkingBlockMode("collapsed"));
    assert.equal(read(), "collapsedcollapsed");
    assert.equal(storage.values.get("ac.thinkingBlocks"), "collapsed");
  });
});

test("the choice stays within its principal namespace", async () => {
  await withSubscribers("fixture-thinking-a", async ({ read, setNamespace, remount, storage }) => {
    await act(async () => saveThinkingBlockMode("collapsed"));
    assert.equal(read(), "collapsedcollapsed");
    setNamespace("fixture-thinking-b");
    await remount();
    assert.equal(read(), "collapse-longcollapse-long", "another principal starts on the default");
    await act(async () => saveThinkingBlockMode("expanded"));
    assert.equal(read(), "expandedexpanded");
    setNamespace("fixture-thinking-a");
    await remount();
    assert.equal(read(), "collapsedcollapsed", "the first principal keeps its choice");
    assert.equal(storage.values.get("agent-console.principal.fixture-thinking-a.ac.thinkingBlocks"), "collapsed");
    assert.equal(storage.values.get("agent-console.principal.fixture-thinking-b.ac.thinkingBlocks"), "expanded");
  });
});