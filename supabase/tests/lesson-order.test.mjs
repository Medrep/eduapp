/* global URL */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { isCatalog } from "../../packages/contracts/src/device.ts";
import { admin, device, disposableLogin, issue, newLesson, result, upload } from "./local-helpers.mjs";

test("subject-local append, ties, published reorder, revision and move", async () => {
  const owner = await disposableLogin(true);
  async function subject() {
    const input = { namePl: "Test", slug: randomUUID(), sortOrder: 1 };
    const { subject } = await admin(owner, "subjects", "POST", input, 201);
    await admin(owner, "subjects", "POST", input, 409);
    return subject.id;
  }
  const source = await subject();
  const destination = await subject();
  const { family } = await admin(owner, "families", "POST", { label: "Test kolejności" }, 201);
  const input = { subjectId: source, familyIds: [family.id] };
  for (const sortOrder of [-1, 0.1, 2147483648, null, "0"]) {
    await admin(owner, "lessons", "POST", { ...input, title: "Test", sortOrder }, 400);
  }
  const drafts = await Promise.all(["A", "B"].map(title => newLesson(owner, title, input)));
  assert.deepEqual(drafts.map(item => item.sortOrder).sort((a, b) => a - b), [10, 20]);
  const other = await newLesson(owner, "C", { subjectId: destination });
  assert.equal(other.sortOrder, 10);
  const fixture = await readFile(new URL("../../fixtures/rocks-soil.html", import.meta.url));
  async function publish(draft) {
    const version = await upload(owner, draft, fixture);
    return (await admin(owner, "lessons/" + draft.id + "/publish", "POST",
      { expectedUpdatedAt: draft.updatedAt, versionId: version.id })).lesson;
  }
  const a = await publish(drafts[0]);
  const b = await publish(drafts[1]);
  const { deviceToken } = await result(await device("pair", undefined,
    { pairingCode: (await issue(owner, family.id)).code }), 200, "pair");
  async function snapshot() {
    const value = await result(await device("catalog", deviceToken), 200, "catalog");
    assert.ok(isCatalog(value));
    assert.ok(!value.lessons.some(item => item.id === other.id));
    return { revision: value.revision, ids: value.lessons.filter(item => item.subjectId === source).map(item => item.id) };
  }
  const patch = (item, changes, status = 200) => admin(owner, "lessons/" + item.id, "PATCH",
    { expectedUpdatedAt: item.updatedAt, ...changes }, status);
  const { revision } = await snapshot();
  const { lesson: tied } = await patch(a, { sortOrder: b.sortOrder });
  assert.equal(tied.activeVersionId, a.activeVersionId);
  await patch(a, { sortOrder: 30 }, 409);
  assert.deepEqual(await snapshot(), { revision: revision + 1, ids: [a.id, b.id].sort() });
  const { lesson: first } = await patch(tied, { sortOrder: 0 });
  assert.deepEqual(await snapshot(), { revision: revision + 2, ids: [a.id, b.id] });
  const { lesson: moved } = await patch(first, { subjectId: destination });
  assert.equal(moved.sortOrder, 20);
  assert.equal(moved.activeVersionId, a.activeVersionId);
  assert.deepEqual(await snapshot(), { revision: revision + 3, ids: [b.id] });
  assert.equal((await patch(moved, { title: "D" })).lesson.sortOrder, 20);
});
