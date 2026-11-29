// What a page in the preview keeps for the one who views it, such as the boxes ticked in a checklist. A served page
// runs sandboxed in an origin of its own, which has no storage, so okfs keeps a small value for it in this browser,
// under okfs's own origin. Each page has one value, by its path.
// Each time okfs sends a frame to a page, the page's address gets a new token, `?okfs-state=`. okfs answers and hears
// only a message that carries the token its frame was last sent with. A page reached by a link has no token in its
// address, and the server sends a framed page with no referrer, so it cannot read or change the value of another
// page, unless a page gives its own token away, as by putting its own address with its query into a link or by
// setting its own referrer policy.
// With the token the server also puts a stand-in `localStorage` at the top of the page (src/stand_in.js), so a page
// that uses plain `localStorage` keeps its values too. okfs sends the values it keeps for the page in the address's
// fragment, `#okfs-storage=`, and the page sends each change back, as the whole set: `STORAGE_SET`. These are kept
// apart from the value of `SET`, as a page may use both.
// Nothing is written to the served folder, so this works with no write flag, and every browser keeps its own.

/** The query parameter of a framed page's address that holds its token. */
export const PARAM = "okfs-state";
/** The message a page sends to ask for its value: `{ type: "okfs:state-get", token }`. */
export const GET = "okfs:state-get";
/** The message a page sends to keep its value: `{ type: "okfs:state-set", token, state }`. A `null` state forgets it. */
export const SET = "okfs:state-set";
/** The answer okfs sends to a get: `{ type: "okfs:state", state }`, `null` when none is kept. */
export const STATE = "okfs:state";
/** The message the stand-in `localStorage` sends at each change: `{ type: "okfs:storage-set", token, items }`. */
export const STORAGE_SET = "okfs:storage-set";
/** The fragment of a framed page's address that holds the values kept for its `localStorage`. */
export const STORAGE_MARK = "okfs-storage=";

/** The longest value a page may keep, as JSON text: the value of `SET`, and apart from it its `localStorage`. */
export const LONGEST_STATE = 100_000;

const keyOf = (path: string): string => `okfs.state:${path}`;
const storageKeyOf = (path: string): string => `okfs.storage:${path}`;

/**
 * A new token, for one send of a frame. `crypto.randomUUID` is only there on https and localhost, and okfs also
 * serves plain http to other machines, so the token is made from `crypto.getRandomValues`.
 */
export const newToken = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * The address a frame is sent to for a page: its own, with a new `token` in its query and the values kept for its
 * `localStorage` in the fragment. Each send has a new address, so a rewritten page loads again: the same address
 * with only a fragment would be a jump within the page.
 */
export const framedUrl = (address: string, path: string, token: string): string =>
  `${address}${address.includes("?") ? "&" : "?"}${PARAM}=${token}#${STORAGE_MARK}${encodeURIComponent(loadStorage(path))}`;

/** What a message from a page asks, with the token it carries: its value, to keep JSON text or `null` to forget, or why it cannot be kept. */
export type Ask = { token: string } & ({ get: true } | { text: string | null } | { storage: string } | { refused: string });

/** What a message from a page asks, or `null` when it is no message of this kind or carries no token. */
export function readAsk(data: unknown): Ask | null {
  if (typeof data !== "object" || data === null) return null;
  const { type, token, state, items } = data as { type?: unknown; token?: unknown; state?: unknown; items?: unknown };
  if ((type !== GET && type !== SET && type !== STORAGE_SET) || typeof token !== "string" || !token) return null;
  if (type === GET) return { token, get: true };
  if (type === STORAGE_SET) {
    if (typeof items !== "object" || items === null || Array.isArray(items) || !Object.values(items).every((value) => typeof value === "string"))
      return { token, refused: "the page's localStorage is not text" };
    const text = JSON.stringify(items);
    if (text.length > LONGEST_STATE) return { token, refused: "the page's localStorage is larger than 100 KB" };
    return { token, storage: text };
  }
  if (state === null || state === undefined) return { token, text: null };
  let text: string | undefined;
  try {
    text = JSON.stringify(state);
  } catch {
    return { token, refused: "the page's state is not JSON" };
  }
  if (text === undefined) return { token, refused: "the page's state is not JSON" };
  if (text.length > LONGEST_STATE) return { token, refused: "the page's state is larger than 100 KB" };
  return { token, text };
}

/** The value kept for a page, or `null` when there is none or storage is blocked. */
export function loadState(path: string): unknown {
  try {
    const text = localStorage.getItem(keyOf(path));
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** Keeps a page's value, or forgets it for `null`. False when the browser's storage is blocked or full. */
export function keepState(path: string, text: string | null): boolean {
  try {
    if (text === null) localStorage.removeItem(keyOf(path));
    else localStorage.setItem(keyOf(path), text);
    return true;
  } catch {
    return false;
  }
}

/** The values kept for a page's `localStorage`, as JSON text of an object: `{}` when there are none or storage is blocked. */
export function loadStorage(path: string): string {
  try {
    return localStorage.getItem(storageKeyOf(path)) ?? "{}";
  } catch {
    return "{}";
  }
}

/** Keeps a page's `localStorage`, given as JSON text of an object, and forgets it when it is empty. False when the browser's storage is blocked or full. */
export function keepStorage(path: string, text: string): boolean {
  try {
    if (text === "{}") localStorage.removeItem(storageKeyOf(path));
    else localStorage.setItem(storageKeyOf(path), text);
    return true;
  } catch {
    return false;
  }
}
