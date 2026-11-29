// A small value kept for a page in this browser, by the page's path.

import { beforeEach, expect, test } from "bun:test";
import { LONGEST_STATE, framedUrl, keepState, keepStorage, loadState, loadStorage, newToken, readAsk } from "./state";

const saved = new Map<string, string>();
let blocked = false;
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => {
      if (blocked) throw new DOMException("blocked", "SecurityError");
      return saved.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (blocked) throw new DOMException("full", "QuotaExceededError");
      saved.set(key, value);
    },
    removeItem: (key: string) => void saved.delete(key),
  },
});

beforeEach(() => {
  saved.clear();
  blocked = false;
});

test("only a get or a set with a token is read, and a set's state becomes JSON text", () => {
  expect(readAsk({ type: "okfs:state-get", token: "t" })).toEqual({ token: "t", get: true });
  expect(readAsk({ type: "okfs:state-set", token: "t", state: [true, false] })).toEqual({ token: "t", text: "[true,false]" });
  expect(readAsk({ type: "okfs:state-set", token: "t", state: { a: "x" } })).toEqual({ token: "t", text: '{"a":"x"}' });
  expect(readAsk({ type: "okfs:state-set", token: "t", state: 0 })).toEqual({ token: "t", text: "0" });
  expect(readAsk({ type: "okfs:state-set", token: "t", state: null })).toEqual({ token: "t", text: null });
  expect(readAsk({ type: "okfs:state-set", token: "t" })).toEqual({ token: "t", text: null });
  expect(readAsk({ type: "okfs:state", token: "t", state: [] })).toBeNull();
  expect(readAsk({ type: "okfs:save", token: "t", state: [] })).toBeNull();
  expect(readAsk("okfs:state-set")).toBeNull();
  expect(readAsk(null)).toBeNull();
});

test("a message without a token, or with one that is not text, is no message", () => {
  for (const type of ["okfs:state-get", "okfs:state-set"]) {
    expect(readAsk({ type, state: [true] })).toBeNull();
    expect(readAsk({ type, token: null, state: null })).toBeNull();
    expect(readAsk({ type, token: "", state: [true] })).toBeNull();
    expect(readAsk({ type, token: 7, state: [true] })).toBeNull();
  }
});

test("a state that is not JSON, or is too large, is refused with the reason", () => {
  expect(readAsk({ type: "okfs:state-set", token: "t", state: 1n })).toEqual({ token: "t", refused: "the page's state is not JSON" });
  expect(readAsk({ type: "okfs:state-set", token: "t", state: () => 1 })).toEqual({ token: "t", refused: "the page's state is not JSON" });
  expect(readAsk({ type: "okfs:state-set", token: "t", state: "x".repeat(LONGEST_STATE) })).toEqual({
    token: "t",
    refused: "the page's state is larger than 100 KB",
  });
});

test("each send has a new token, and the address carries it and the page's kept localStorage", () => {
  const a = newToken();
  expect(a).toMatch(/^[0-9a-f]{32}$/);
  expect(newToken()).not.toBe(a);
  expect(framedUrl("/raw/a/list.html", "a/list.html", a)).toBe(`/raw/a/list.html?okfs-state=${a}#okfs-storage=%7B%7D`);
  expect(keepStorage("a/list.html", '{"done:1":"yes","x":"a#b&c"}')).toBe(true);
  const url = framedUrl("/raw/a/list.html?k=1", "a/list.html", a);
  expect(url.startsWith(`/raw/a/list.html?k=1&okfs-state=${a}#okfs-storage=`)).toBe(true);
  expect(JSON.parse(decodeURIComponent(url.slice(url.indexOf("#okfs-storage=") + 14)))).toEqual({ "done:1": "yes", x: "a#b&c" });
});

test("a localStorage change is read as JSON text of its values, and anything else is refused", () => {
  expect(readAsk({ type: "okfs:storage-set", token: "t", items: { a: "1" } })).toEqual({ token: "t", storage: '{"a":"1"}' });
  expect(readAsk({ type: "okfs:storage-set", token: "t", items: {} })).toEqual({ token: "t", storage: "{}" });
  for (const items of [undefined, null, ["a"], { a: 1 }, "a"])
    expect(readAsk({ type: "okfs:storage-set", token: "t", items })).toEqual({ token: "t", refused: "the page's localStorage is not text" });
  expect(readAsk({ type: "okfs:storage-set", token: "t", items: { a: "x".repeat(LONGEST_STATE) } })).toEqual({
    token: "t",
    refused: "the page's localStorage is larger than 100 KB",
  });
  expect(readAsk({ type: "okfs:storage-set", items: { a: "1" } })).toBeNull();
});

test("each page keeps its own localStorage, apart from its value, and an empty one is forgotten", () => {
  expect(loadStorage("a/list.html")).toBe("{}");
  expect(keepStorage("a/list.html", '{"a":"1"}')).toBe(true);
  expect(keepState("a/list.html", "[true]")).toBe(true);
  expect(loadStorage("a/list.html")).toBe('{"a":"1"}');
  expect(loadStorage("b/list.html")).toBe("{}");
  expect(loadState("a/list.html")).toEqual([true]);
  expect(keepStorage("a/list.html", "{}")).toBe(true);
  expect(saved.has("okfs.storage:a/list.html")).toBe(false);
  blocked = true;
  expect(keepStorage("a/list.html", '{"a":"2"}')).toBe(false);
  expect(loadStorage("a/list.html")).toBe("{}");
});

test("each page keeps its own value, and null forgets it", () => {
  expect(loadState("a/list.html")).toBeNull();
  expect(keepState("a/list.html", "[true]")).toBe(true);
  expect(keepState("b/list.html", '{"n":2}')).toBe(true);
  expect(loadState("a/list.html")).toEqual([true]);
  expect(loadState("b/list.html")).toEqual({ n: 2 });
  expect(keepState("a/list.html", null)).toBe(true);
  expect(loadState("a/list.html")).toBeNull();
  expect(loadState("b/list.html")).toEqual({ n: 2 });
});

test("blocked storage keeps nothing and loads nothing, and says so", () => {
  keepState("list.html", "[true]");
  blocked = true;
  expect(keepState("list.html", "[false]")).toBe(false);
  expect(loadState("list.html")).toBeNull();
});
