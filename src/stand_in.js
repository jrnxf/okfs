// Put at the top of a page that okfs shows in its preview (src/raw.rs), before any script of the page's own.
// The page runs sandboxed in an origin of its own, where localStorage and sessionStorage throw. This gives the page
// a localStorage that okfs keeps for it, in the viewer's browser, and a sessionStorage that lasts while the page is
// open. The preview sends the values it keeps for the page in the address's fragment, `#okfs-storage=`, and the page's
// token in its query, `?okfs-state=` (ui/src/state.ts). The fragment is taken off at once, so the page never sees it.
// Each change is sent to the preview with the token, as the whole set of values.
(() => {
  document.currentScript?.remove();
  const token = new URLSearchParams(location.search).get("okfs-state");
  const mark = "#okfs-storage=";
  let kept = null;
  if (location.hash.startsWith(mark)) {
    try {
      const values = JSON.parse(decodeURIComponent(location.hash.slice(mark.length)));
      if (values && typeof values === "object" && !Array.isArray(values)) kept = values;
    } catch {}
    try {
      history.replaceState(history.state, "", location.pathname + location.search);
    } catch {}
  }

  // A Storage of the browser's own kind: methods, `length`, and each value as a property, as in `localStorage.theme`.
  const storage = (items, changed) => {
    const methods = {
      getItem: (key) => items.get(String(key)) ?? null,
      setItem: (key, value) => {
        items.set(String(key), String(value));
        changed();
      },
      removeItem: (key) => {
        if (items.delete(String(key))) changed();
      },
      clear: () => {
        if (!items.size) return;
        items.clear();
        changed();
      },
      key: (index) => [...items.keys()][index] ?? null,
      get length() {
        return items.size;
      },
    };
    const own = (key) => typeof key === "symbol" || key in methods;
    return new Proxy(methods, {
      get: (target, key) => (own(key) ? Reflect.get(target, key) : items.get(key)),
      set: (target, key, value) => {
        if (own(key)) return false;
        methods.setItem(key, value);
        return true;
      },
      deleteProperty: (target, key) => {
        if (!own(key)) methods.removeItem(key);
        return true;
      },
      has: (target, key) => own(key) || items.has(key),
      ownKeys: () => [...items.keys()],
      getOwnPropertyDescriptor: (target, key) =>
        own(key) || !items.has(key) ? undefined : { value: items.get(key), writable: true, enumerable: true, configurable: true },
    });
  };

  const local = new Map(kept ? Object.entries(kept).filter(([, value]) => typeof value === "string") : []);
  // Without the values okfs keeps, as after the page loads itself again, a change would send fewer values than are
  // kept and lose the others: such a page keeps its changes while it is open, and okfs keeps nothing of them.
  let queued = false;
  const keep = () => {
    if (!kept || !token || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      parent.postMessage({ type: "okfs:storage-set", token, items: Object.fromEntries(local) }, "*");
    });
  };
  for (const [name, items, changed] of [
    ["localStorage", local, keep],
    ["sessionStorage", new Map(), () => {}],
  ]) {
    try {
      // Storage that works is left as it is.
      if (window[name]) continue;
    } catch {}
    try {
      Object.defineProperty(window, name, { value: storage(items, changed), configurable: true, enumerable: true });
    } catch {}
  }
})();
