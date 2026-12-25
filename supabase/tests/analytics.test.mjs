/* global URL */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { admin, credentials, device, disposableLogin, issue, local, newLesson, request, result, upload } from "./local-helpers.mjs";
import { localPsql } from "../local-runtime.mjs";

test("private activity ingestion, reporting, authorization and immutable cumulative sessions", async () => {
  const owner = await disposableLogin(true);
  const outsider = await disposableLogin(false);
  const create = async () => (await admin(owner, "families", "POST", { label: randomUUID() }, 201)).family;
  const a = await create();
  const b = await create();
  async function pair(family) {
    return result(await device("pair", undefined, { pairingCode: (await issue(owner, family.id)).code }), 200, "pair");
  }
  const first = await pair(a);
  const sibling = await pair(a);
  const other = await pair(b);
  const lesson = await newLesson(owner, "Prywatna lekcja", { familyIds: [a.id] });
  const shared = await newLesson(owner, "Wspólna", { familyIds: [a.id, b.id] });
  const html = await readFile(new URL("../../fixtures/rocks-soil.html", import.meta.url));
  const publish = async (item, version) => (await admin(owner, "lessons/" + item.id + "/publish", "POST",
    { expectedUpdatedAt: item.updatedAt, versionId: version.id })).lesson;
  const v1 = await upload(owner, lesson, html);
  const v2 = await upload(owner, lesson, html);
  const published = await publish(lesson, v1);
  const common = await publish(shared, await upload(owner, shared, html));
  const row = { lessonId: lesson.id, versionId: v1.id, sessionId: randomUUID(),
    startedAt: new Date().toISOString(), activeMs: 1200, ended: false };
  const submit = async (client, sessions, status = 200) =>
    result(await device("analytics/sessions", client.deviceToken, { sessions }), status, "sessions");
  const history = "analytics/lessons/" + lesson.id;
  const detail = async (filter = "") => admin(owner, history + filter);
  const revision = () => localPsql("select revision from public.catalog_revision;");
  const originalRevision = revision();
  await admin(outsider, "analytics/summary", "GET", undefined, 403);
  await admin(owner, "analytics/activity?period=60", "GET", undefined, 400);
  for (const token of [local.publicKey, outsider.token]) {
    const headers = { ...credentials(local.publicKey), Authorization: "Bearer " + token };
    for (const response of [
      await request("/rest/v1/lesson_sessions", { headers }),
      await request("/rest/v1/rpc/mn_usage_report", { headers, method: "POST",
        body: { p_user: owner.id, p_session: randomUUID(), p_kind: "summary", p_filters: {} } }),
    ]) {
      assert.equal(response.ok, false);
      await response.body?.cancel();
    }
  }
  await submit({ deviceToken: "A".repeat(43) }, [row], 401);
  for (const sessions of [[], [row,row], [{ ...row, familyId: b.id }], [{ ...row, activeMs: -1 }],
    [{ ...row, activeMs: 86400001 }], [{ ...row, startedAt: "yesterday" }],
    Array.from({ length: 26 }, () => ({ ...row, sessionId: randomUUID() }))]) await submit(first, sessions, 400);
  assert.deepEqual((await submit(other, [row])).accepted, []);
  for (const fields of [{ versionId: common.activeVersionId }, { startedAt: "2000-01-01T00:00:00.000Z" },
    { startedAt: "2099-01-01T00:00:00.000Z" }, { activeMs: 80000000 }]) {
    assert.deepEqual((await submit(first, [{ ...row, ...fields }])).accepted, []);
  }
  const commonRow = { ...row, sessionId: randomUUID(), lessonId: shared.id, versionId: common.activeVersionId };
  assert.deepEqual((await submit(first, [row, commonRow])).accepted.sort(), [row.sessionId, commonRow.sessionId].sort());
  for (const client of [other, sibling]) assert.deepEqual((await submit(client, [commonRow])).accepted, []);
  assert.deepEqual((await submit(first, [{ ...row, versionId: v2.id }])).accepted, []);
  await Promise.all([submit(first, [row]), submit(first, [{ ...row, activeMs: 7000 }])]);
  await submit(first, [{ ...row, activeMs: 5000, ended: true }]);
  await submit(first, [row]);
  assert.equal(localPsql("select ended from public.lesson_sessions where session_id=:'id';", { id: row.sessionId }), "t");
  assert.equal((await detail()).lessons[0].activeMs, 7000);
  assert.equal((await detail()).lessons[0].views, 1);
  assert.equal((await detail("?familyId=" + b.id)).lessons.length, 0);
  assert.equal((await detail("?deviceId=" + sibling.deviceId)).lessons.length, 0);
  assert.equal((await detail("?subjectId=" + randomUUID())).lessons.length, 0);
  const batch = Array.from({ length: 25 }, () => ({ ...row, sessionId: randomUUID(), ended: true }));
  await submit(first, batch);
  await submit(first, batch);
  assert.equal((await detail()).history.length, 25);
  assert.equal((await detail("?page=2")).history.length, 1);
  const dashboard = await admin(owner, "analytics/activity?deviceId=" + first.deviceId);
  assert.equal(dashboard.daily.reduce((sum, d) => sum + d.views, 0), 27);
  assert.equal(dashboard.daily.reduce((sum, d) => sum + d.activeMs, 0), 38200);
  assert.equal(revision(), originalRevision);
  const upgraded = await publish(published, v2);
  await submit(first, [{ ...row, sessionId: randomUUID() }]);
  const rolled = await publish(upgraded, v1);
  await admin(owner, "lessons/" + lesson.id + "/unpublish", "POST", { expectedUpdatedAt: rolled.updatedAt });
  assert.deepEqual((await submit(first, [row])).accepted, []);
  localPsql("update mn_internal.analytics_rate set requests=20,minute_start=date_trunc('minute',now()) where device_id=:'id';",
    { id: sibling.deviceId });
  await submit(sibling, [commonRow], 429);
  localPsql("update mn_internal.analytics_rate set submitted=1999,requests=0 where device_id=:'id';",
    { id: sibling.deviceId });
  const last = { ...commonRow, sessionId: randomUUID() };
  assert.deepEqual((await submit(sibling, [last])).accepted, [last.sessionId]);
  await submit(sibling, [last], 429);
  await admin(owner, "devices/" + first.deviceId + "/revoke", "POST", {});
  await submit(first, [commonRow], 403);
  assert.equal((await detail()).lessons[0].views, 27);
  assert.equal((await detail()).history[0].family, a.label);
  assert.equal((await admin(owner, "analytics/summary?deviceId=" + first.deviceId)).lessons.length, 2);
});

test("Warsaw day boundary and delayed visits are filtered by start, not receipt", async () => {
  const owner = await disposableLogin(true);
  const item = await newLesson(owner, "Okresy");
  const version = await upload(owner, item, await readFile(new URL("../../fixtures/rocks-soil.html", import.meta.url)));
  await admin(owner, "lessons/" + item.id + "/publish", "POST", { expectedUpdatedAt: item.updatedAt, versionId: version.id });
  const client = await result(await device("pair", undefined, { pairingCode: (await issue(owner)).code }), 200, "pair");
  // Only the disposable device created in this test predates the submission window.
  localPsql("update public.devices set created_at=now()-interval '100 days' where id=:'id';", { id: client.deviceId });
  const days = [0,6,7,29,30,89,91];
  const sessions = days.map(n => ({
    lessonId: item.id, versionId: version.id, sessionId: randomUUID(), activeMs: 2000, ended: true,
    startedAt: localPsql(`select to_char((((now() at time zone 'Europe/Warsaw')::date - ${n})::timestamp
      at time zone 'Europe/Warsaw') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');`),
  }));
  const receipt = await result(await device("analytics/sessions", client.deviceToken, { sessions }), 200, "delayed");
  assert.equal(receipt.accepted.length, 6);
  for (const [period, count] of [["all",6],["7",2],["30",4]]) {
    const report = await admin(owner, "analytics/activity?deviceId=" + client.deviceId + "&period=" + period);
    assert.equal(report.daily.length, count);
    assert.equal(report.daily.at(-1).day, report.today);
    assert.equal(report.lessons[0].activeMs, count * 2000);
  }
});
