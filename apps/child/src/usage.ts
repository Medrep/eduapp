import { currentPairing, get, transactionDone } from "./catalog-store.ts";
import { failure, submitSessions } from "./device-api.ts";
import { visitClock } from "./visit-clock.ts";
import { record, uuid } from "../../../packages/contracts/src/device.ts";

type Visit = {
  sessionId: string; lessonId: string; versionId: string; startedAt: string; activeMs: number; ended: boolean;
};
type Pending = Visit & { generation: string };
const database = "mojanauka-usage";
const maxPending = 500;
const maxAge = 90 * 86400_000;

function valid(row: unknown): row is Pending {
  return record(row) && uuid(row.sessionId) && uuid(row.lessonId) && uuid(row.versionId) && uuid(row.generation) &&
    typeof row.startedAt === "string" && Number.isFinite(Date.parse(row.startedAt)) &&
    new Date(row.startedAt).toISOString() === row.startedAt && Date.parse(row.startedAt) >= Date.now() - maxAge &&
    typeof row.ended === "boolean" && typeof row.activeMs === "number" && Number.isInteger(row.activeMs) &&
    row.activeMs >= 0 && row.activeMs <= 86400_000;
}

// A blocked, corrupt or newer analytics database must never hold a library transaction.
let openingBlocked = false;
async function update<T>(action: (store: IDBObjectStore) => Promise<T>) {
  if (openingBlocked) throw new Error("Usage database unavailable");
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open(database, 1);
    let blocked = false;
    const timeout = window.setTimeout(() => {
      blocked = openingBlocked = true;
      reject(new Error("Usage database unavailable"));
    }, 3_000);
    opening.onupgradeneeded = () => opening.result.createObjectStore("pending", { keyPath: "sessionId" });
    opening.onblocked = () => { blocked = true; reject(new Error("Blocked")); };
    opening.onerror = () => {
      window.clearTimeout(timeout);
      openingBlocked = false;
      reject(opening.error);
    };
    opening.onsuccess = () => {
      window.clearTimeout(timeout);
      openingBlocked = false;
      if (blocked) opening.result.close();
      else resolve(opening.result);
    };
  });
  try {
    const tx = db.transaction("pending", "readwrite");
    const done = transactionDone(tx);
    void done.catch(() => undefined);
    const value = await action(tx.objectStore("pending"));
    await done;
    return value;
  } finally { db.close(); }
}

async function checkpoint(row: Pending) {
  if ((await currentPairing())?.generation !== row.generation) return;
  await update(async store => {
    const existing: unknown = await get(store.get(row.sessionId));
    if (valid(existing) && (existing.ended || existing.activeMs > row.activeMs)) return;
    if (!existing && await get(store.count()) >= maxPending) {
      const oldest = (await get<Pending[]>(store.getAll())).sort((a,b) => a.startedAt.localeCompare(b.startedAt))[0];
      if (oldest) store.delete(oldest.sessionId);
    }
    store.put(row);
  });
  if (row.ended) scheduleUsage();
}

async function flush() {
  const identity = await currentPairing();
  if (!identity || identity.generation !== generation || identity.generation === deniedGeneration) return;
  const batch = await update(async store => {
    const rows: Pending[] = [];
    for (const row of await get<Pending[]>(store.getAll())) {
      const key = row.sessionId;
      if (!valid(row)) store.delete(key);
      else if (row.generation === identity.generation && rows.length < 25) rows.push(row);
    }
    return rows;
  });
  if (!batch.length || !navigator.onLine || (await currentPairing())?.generation !== identity.generation) return;
  await submitSessions(identity, batch.map(({ sessionId, lessonId, versionId, startedAt, activeMs, ended }) =>
    ({ sessionId, lessonId, versionId, startedAt, activeMs, ended })));
  // A 200 receipt covers every submitted item, including terminal authorization/age rejections.
  await update(async store => {
    for (const sent of batch) {
      const latest: unknown = await get(store.get(sent.sessionId));
      if (valid(latest) && latest.generation === sent.generation &&
          latest.activeMs === sent.activeMs && latest.ended === sent.ended) store.delete(sent.sessionId);
    }
  });
  if (batch.length === 25) scheduleUsage(4_000);
}

let scheduled: number | undefined;
let sending = false;
let attempts = 0;
let deniedGeneration: string | undefined;
let generation: string | undefined;
function scheduleUsage(delay = 250) {
  if (scheduled !== undefined || !generation || deniedGeneration === generation) return;
  scheduled = window.setTimeout(() => {
    scheduled = undefined;
    if (!generation || deniedGeneration === generation) return;
    if (sending) { scheduleUsage(4_000); return; }
    sending = true;
    const owner = generation;
    const send = async () => {
      if (navigator.locks) await navigator.locks.request("lesson-usage-send", flush);
      else await flush();
    };
    void send().then(() => { attempts = 0; }, error => {
      if (owner !== generation) return;
      if (failure(error) === "auth") deniedGeneration = owner;
      else if (attempts < 6) scheduleUsage(Math.min(300_000, 10_000 * 2 ** attempts++));
    }).finally(() => { sending = false; });
  }, delay);
}

export function observeUsage(current: string | undefined) {
  generation = current;
  attempts = 0;
  const sync = () => scheduleUsage();
  sync();
  window.addEventListener("online", sync);
  return () => {
    window.removeEventListener("online", sync);
    window.clearTimeout(scheduled);
    scheduled = undefined;
    generation = undefined;
  };
}

export function discardUsage(previous: string | undefined) {
  void update(async store => {
    for (const row of await get<Pending[]>(store.getAll())) {
      if (!valid(row) || row.generation === previous) store.delete(row.sessionId);
    }
  }).catch(() => undefined);
}

export function startVisit(generation: string, lessonId: string, versionId: string) {
  const visit = { generation, lessonId, versionId, sessionId: crypto.randomUUID(), startedAt: new Date().toISOString() };
  const measure = visitClock(performance.now(), !document.hidden);
  let suspended = false;
  function save(ended = false) {
    const activeMs = measure(performance.now(), !ended && !document.hidden && !suspended);
    void checkpoint({ ...visit, activeMs, ended }).catch(() => undefined);
  }
  const visibility = () => save();
  const suspend = () => { suspended = true; save(); };
  const resume = () => { suspended = false; save(); };
  document.addEventListener("visibilitychange", visibility);
  document.addEventListener("freeze", suspend);
  document.addEventListener("resume", resume);
  window.addEventListener("pagehide", suspend);
  window.addEventListener("pageshow", resume);
  const timer = window.setInterval(() => { if (!suspended && !document.hidden) save(); }, 15_000);
  save();
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", visibility);
    document.removeEventListener("freeze", suspend);
    document.removeEventListener("resume", resume);
    window.removeEventListener("pagehide", suspend);
    window.removeEventListener("pageshow", resume);
    save(true);
  };
}
