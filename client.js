// =====================================================================
//  client.js · talks to the Tracker API (Cloudflare Worker + D1)
//  Row-level writes: each cell is its own row, so two people editing
//  different things never collide.
// =====================================================================
import { API_BASE } from "./config.js";

let TOKEN = null, ME = null, cache = null, listeners = {};
let pending = new Map(), timer = null, busy = 0;

export const token = () => TOKEN;
export const me = () => ME;
export const db = () => cache;
export const isBusy = () => busy > 0 || pending.size > 0;

function remember() { try { sessionStorage.setItem("tz_s", JSON.stringify({ t: TOKEN, m: ME })); } catch (e) {} }
export function restore() {
  try { const s = JSON.parse(sessionStorage.getItem("tz_s") || "null");
    if (s && s.t) { TOKEN = s.t; ME = s.m; return true; } } catch (e) {}
  return false;
}
export function signOut() {
  if (TOKEN) call("/api/logout", "POST").catch(() => {});
  TOKEN = null; ME = null; cache = null;
  try { sessionStorage.removeItem("tz_s"); } catch (e) {}
}

async function call(path, method = "GET", body) {
  let r;
  try {
    r = await fetch(API_BASE + path, {
      method,
      headers: { "Content-Type": "application/json", ...(TOKEN ? { Authorization: "Bearer " + TOKEN } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (e) {
    throw new Error("Cannot reach the server. Check your connection, or that API_BASE in config.js is right.");
  }
  let j = null; try { j = await r.json(); } catch (e) {}
  if (!r.ok) {
    const err = new Error((j && j.error) || "Server error " + r.status);
    err.status = r.status;
    if (r.status === 401 && TOKEN) { TOKEN = null; ME = null; try { sessionStorage.removeItem("tz_s"); } catch (e) {} }
    throw err;
  }
  return j;
}
export { call };

/* ---------- sign in ---------- */
export const health = () => call("/api/health");
export async function firstAdmin(username, name, password) {
  await call("/api/setup", "POST", { username, name, password });
  return signIn(username, password);
}
export async function signIn(username, password) {
  const r = await call("/api/login", "POST", { username: String(username).trim(), password });
  TOKEN = r.token; ME = r.user; remember();
  return ME;
}
export async function changeMyPassword(current, password) {
  await call("/api/me/password", "POST", { current, password });
  if (ME) { ME.mustChange = false; remember(); }
}

/* ---------- read ---------- */
export async function load() {
  const s = await call("/api/state");
  cache = { cfg: s.cfg, engagements: s.engagements, entries: s.entries, users: s.users };
  if (s.me) { ME = s.me; remember(); }
  return cache;
}

/* ---------- writes: one row at a time ---------- */
async function guarded(fn) {
  busy++;
  try { return await fn(); } finally { busy--; }
}
export const saveAssignment = a => guarded(async () => {
  const r = await call("/api/assignment", "PUT", a);
  cache.engagements[a.id] = r; return r;
});
export const patchAssignment = (id, patch) => guarded(async () => {
  const r = await call("/api/assignment/" + encodeURIComponent(id), "PATCH", patch);
  cache.engagements[id] = r; return r;
});
export const deleteAssignment = id => guarded(async () => {
  await call("/api/assignment/" + encodeURIComponent(id), "DELETE");
  delete cache.engagements[id];
});
export const saveConfig = cfg => guarded(async () => { await call("/api/config", "PUT", cfg); cache.cfg = cfg; });
export const createUser = (username, name, member) => guarded(() => call("/api/users", "POST", { username, name, member }));
export const updateUser = (id, patch) => guarded(async () => {
  const r = await call("/api/users/" + encodeURIComponent(id), "PATCH", patch);
  cache.users[id] = r; return r;
});
export const deleteUser = id => guarded(async () => {
  await call("/api/users/" + encodeURIComponent(id), "DELETE"); delete cache.users[id];
});
export const resetPassword = id => guarded(() => call("/api/users/" + encodeURIComponent(id) + "/password", "POST"));
export const bulkEntries = items => guarded(() => call("/api/entries/bulk", "POST", { items }));

/* One cell. Typed fast, so debounced per cell and sent on its own. */
export function queueEntry(e) {
  const key = `${e.date}~${e.person}~${e.aid}~${e.stepId || "_"}`;
  const empty = !(+e.est) && !(+e.act) && !String(e.comment || "").trim();
  if (empty) delete cache.entries[key]; else cache.entries[key] = { ...e };
  pending.set(key, e);
  clearTimeout(timer);
  listeners.saving && listeners.saving("Saving…");
  timer = setTimeout(flush, 900);
  return key;
}
export async function flush() {
  if (!pending.size) return;
  const batch = [...pending.values()]; pending.clear();
  busy++;
  try {
    if (batch.length === 1) await call("/api/entry", "PUT", batch[0]);
    else await call("/api/entries/bulk", "POST", { items: batch });
    listeners.saving && listeners.saving("");
  } catch (e) {
    batch.forEach(x => pending.set(`${x.date}~${x.person}~${x.aid}~${x.stepId || "_"}`, x));
    listeners.saving && listeners.saving("Not saved");
    listeners.error && listeners.error(e.message);
  } finally { busy--; }
}

/* ---------- keep up with other people ---------- */
export function watch(handlers) {
  listeners = handlers || {};
  setInterval(async () => {
    if (!TOKEN || pending.size || busy) return;
    if (listeners.hold && listeners.hold()) return;
    try {
      const before = JSON.stringify([Object.keys(cache?.entries || {}).length,
        Object.keys(cache?.engagements || {}).length]);
      await load();
      const after = JSON.stringify([Object.keys(cache.entries).length, Object.keys(cache.engagements).length]);
      if (before !== after) listeners.reload && listeners.reload();
    } catch (e) {}
  }, 15000);
}
window.addEventListener("beforeunload", e => { if (pending.size) { flush(); e.preventDefault(); e.returnValue = ""; } });
