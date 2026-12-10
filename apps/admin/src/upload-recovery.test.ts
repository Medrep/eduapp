import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { forgetUpload, pendingUpload, rememberUpload, type Upload } from "./upload-recovery.ts";

const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  get length() { return this.items.size; }
  clear() { this.items.clear(); }
  getItem(key: string) { return this.items.get(key) ?? null; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  removeItem(key: string) { this.items.delete(key); }
  setItem(key: string, value: string) { this.items.set(key, value); }
}
beforeEach(() => Object.defineProperty(globalThis, "localStorage", { configurable: true, value: new MemoryStorage() }));
afterEach(() => {
  if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

const upload = (): Upload => ({ id: randomUUID(), ownerId: randomUUID(), lessonId: randomUUID(),
  backendOrigin: "http://127.0.0.1:54321", sha256: "a".repeat(64), sizeBytes: 333033, savedAt: Date.now() });
const read = (entry: Upload) => pendingUpload(entry.backendOrigin, entry.ownerId, entry.lessonId);

test("F3 recovery metadata is scoped to the exact backend, owner and lesson", () => {
  const entry = upload();
  rememberUpload(entry);
  assert.deepEqual(read(entry), entry);
  assert.equal(pendingUpload("http://127.0.0.1:59999", entry.ownerId, entry.lessonId), undefined);
  assert.equal(pendingUpload(entry.backendOrigin, randomUUID(), entry.lessonId), undefined);
  assert.equal(pendingUpload(entry.backendOrigin, entry.ownerId, randomUUID()), undefined);
  forgetUpload(entry);
  assert.equal(read(entry), undefined);
});

test("F3 recovery rejects extra fields rather than persisting secrets or content", () => {
  for (const field of ["file", "html", "token", "uploadUrl"]) {
    assert.throws(() => rememberUpload({ ...upload(), [field]: "never persist this" }));
    assert.equal(localStorage.length, 0);
  }
});

test("F3 recovery discards expired, future, malformed, oversized and mis-keyed records", () => {
  const entry = upload();
  rememberUpload(entry);
  const key = localStorage.key(0)!;
  for (const raw of [
    JSON.stringify({ ...entry, savedAt: Date.now() - 8 * 24 * 60 * 60_000 }),
    JSON.stringify({ ...entry, savedAt: Date.now() + 60_000 }),
    "{", "x".repeat(2048), JSON.stringify({ ...entry, lessonId: randomUUID() }),
    JSON.stringify({ ...entry, sizeBytes: 0 }), JSON.stringify({ ...entry, sha256: "invalid" }),
  ]) {
    localStorage.setItem(key, raw);
    assert.equal(read(entry), undefined);
    assert.equal(localStorage.length, 0);
  }
});

test("F3 recovery caps retained records at 20 and leaves unrelated storage alone", () => {
  localStorage.setItem("unrelated", "retained");
  for (let index = 0; index < 25; index += 1) rememberUpload({ ...upload(), savedAt: Date.now() - 1000 + index });
  assert.equal(localStorage.length, 21);
  assert.equal(localStorage.getItem("unrelated"), "retained");
});

test("F3 late completion cannot clear a newer upload for the same lesson", () => {
  const entry = upload();
  const next = { ...entry, id: randomUUID() };
  rememberUpload(entry);
  rememberUpload(next);
  forgetUpload(entry);
  assert.deepEqual(read(next), next);
  forgetUpload(next);
  assert.equal(read(next), undefined);
});

test("F3 retention keeps the just-saved operation when timestamps tie at capacity", () => {
  const savedAt = Date.now();
  for (let index = 0; index < 20; index += 1) rememberUpload({ ...upload(), savedAt });
  const next = { ...upload(), savedAt };
  rememberUpload(next);
  assert.equal(localStorage.length, 20);
  assert.deepEqual(read(next), next);
});
