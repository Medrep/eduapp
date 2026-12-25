/* global URL, process, console, fetch, AbortSignal, localStorage, Storage, DOMException */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { localPsql } from "../local-runtime.mjs";
import { admin, adminOrigin, credentials, edge, fingerprint, local, newLesson, request, result, upload } from "./local-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = await readFile(new URL("../../fixtures/rocks-soil.html", import.meta.url));
let preview;

before(async () => {
  const vite = join(root, "node_modules/vite/bin/vite.js");
  const options = { cwd: join(root, "apps/admin"), env: { ...process.env,
    VITE_SUPABASE_URL: local.origin, VITE_SUPABASE_PUBLISHABLE_KEY: local.publicKey } };
  const built = spawnSync(process.execPath, [vite, "build"], { ...options, encoding: "utf8" });
  assert.equal(built.status, 0, "Local Admin build failed.");
  preview = spawn(process.execPath, [vite, "preview"], { ...options, stdio: "ignore" });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await fetch(adminOrigin, { signal: AbortSignal.timeout(500) }).then(r => r.ok, () => false)) return;
    await delay(100);
  }
  throw new Error("Local Admin preview did not start.");
});

after(() => { preview?.kill(); });

async function authenticate(owner) {
  const auth = await result(await request("/auth/v1/token?grant_type=password", {
    method: "POST", headers: { apikey: local.publicKey }, body: { email: owner.email, password: owner.password },
  }), 200, "Disposable owner login");
  owner.token = auth.access_token;
  return owner;
}

async function ownerAccount(active = true) {
  const email = `f3-${randomUUID()}@example.com`;
  const password = randomBytes(24).toString("base64url") + "A!7";
  const account = await result(await request("/auth/v1/admin/users", {
    method: "POST", headers: credentials(local.serviceKey), body: { email, password, email_confirm: true },
  }), 200, "Disposable owner creation");
  assert.match(account.id, /^[a-f0-9-]{36}$/);
  if (active) localPsql("insert into public.admin_users(user_id,active) values (:'owner'::uuid,true);", { owner: account.id });
  return authenticate({ id: account.id, email, password });
}

async function login(page, owner) {
  await page.goto(adminOrigin);
  await page.getByLabel("E-mail", { exact: true }).fill(owner.email);
  await page.getByLabel("Hasło", { exact: true }).fill(owner.password);
  await page.getByRole("button", { name: "Zaloguj", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Panel administratora" })).toBeVisible();
}

async function edit(page, lesson) {
  await page.getByRole("button", { name: `Edytuj lekcję: ${lesson.title}`, exact: true }).click();
  await expect(page.getByRole("button", { name: "Prześlij i sprawdź", exact: true })).toBeVisible();
}

async function withLessonLock(id, exercise) {
  const holder = spawn("docker", ["exec", "-i", "supabase_db_moja-nauka-local", "psql", "-X", "-qAt",
    "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres", "-v", `lesson_id=${id}`], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise(resolve => { holder.once("error", () => resolve(1)); holder.once("close", resolve); });
  const lines = createInterface({ input: holder.stdout });
  const locked = new Promise(resolve => lines.on("line", line => { if (line === "f3-locked") resolve(true); }));
  holder.stdin.on("error", () => undefined);
  holder.stdin.write("begin; select id from public.lessons where id=:'lesson_id'::uuid for update;\n\\echo f3-locked\n");
  try {
    assert.equal(await Promise.race([locked, exited.then(() => false), delay(5000, false, { ref: false })]), true);
    await exercise();
  } finally {
    holder.stdin.end("rollback;\n\\q\n");
    await exited;
    lines.close();
  }
}

async function chooseAndUpload(page, bytes = fixture) {
  await page.getByLabel("Plik HTML", { exact: true }).setInputFiles({ name: "rocks-soil.html", mimeType: "text/html", buffer: bytes });
  await page.getByRole("button", { name: "Prześlij i sprawdź", exact: true }).click();
}

async function recoveryRecords(page) {
  return page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("mojanauka-admin-upload-v1:"))
    .map(key => JSON.parse(localStorage.getItem(key))));
}

for (const mode of ["successful Storage upload", "lost finalization response", "expired session during finalization"]) test(`F3 ${mode} survives browser restart and fresh owner login without another PUT`, { timeout: 60_000 }, async () => {
  const owner = await ownerAccount();
  const lesson = await newLesson(owner, `F3 odzyskanie ${randomUUID()}`);
  const profile = await mkdtemp(join(tmpdir(), "moja-f3-recovery-"));
  let context;
  let uploadId;
  let heldRoute;
  let puts = 0;
  const launch = async () => {
    const next = await chromium.launchPersistentContext(profile, { headless: true });
    next.on("response", response => {
      if (response.request().method() === "PUT" && response.ok() &&
          new URL(response.url()).pathname.includes("/upload/sign/lesson-staging/")) puts += 1;
    });
    return next;
  };
  try {
    context = await launch();
    let page = context.pages()[0];
    await login(page, owner);
    await edit(page, lesson);
    await page.route(`**/lessons/${lesson.id}/upload-finalize`, async route => {
      uploadId = route.request().postDataJSON().uploadId;
      if (mode === "lost finalization response") assert.equal((await route.fetch()).status(), 200);
      if (mode === "expired session during finalization") heldRoute = route;
      else await route.abort("failed");
    });
    if (mode === "expired session during finalization") {
      await chooseAndUpload(page);
      await expect.poll(() => uploadId).toBeTruthy();
      await withLessonLock(lesson.id, async () => {
        await heldRoute.continue();
        await expect.poll(() => localPsql("select state='uploaded' and exists(select 1 from storage.objects where bucket_id='lesson-bundles' and name='lessons/' || p.lesson_id || '/versions/' || p.id || '.html') from public.pending_uploads p where p.id=:'id'::uuid;", { id: uploadId })).toBe("t");
        localPsql("delete from auth.sessions where user_id=:'owner'::uuid;", { owner: owner.id });
        await context.close();
        context = undefined;
      });
      await authenticate(owner);
    } else {
      await chooseAndUpload(page);
      await expect(page.getByRole("alert")).toBeVisible();
      const saved = await recoveryRecords(page);
      assert.equal(saved.length, 1);
      assert.deepEqual(Object.keys(saved[0]).sort(), ["backendOrigin", "id", "lessonId", "ownerId", "savedAt", "sha256", "sizeBytes"]);
      assert.equal(saved[0].ownerId, owner.id);
      assert.equal(saved[0].lessonId, lesson.id);
    }
    await expect.poll(() => uploadId).toBeTruthy();
    assert.equal(puts, 1);
    const stagePresent = localPsql("select exists(select 1 from storage.objects where bucket_id='lesson-staging' and name='uploads/' || :'id' || '.html');", { id: uploadId }) === "t";
    assert.equal(stagePresent, true);
    assert.equal((await admin(owner, `lessons/${lesson.id}/versions`)).versions.length, mode === "lost finalization response" ? 1 : 0);
    await context?.close();
    context = await launch();
    page = context.pages()[0];
    await login(page, owner);
    await edit(page, lesson);
    const resume = page.getByRole("button", { name: "Wznów sprawdzanie", exact: true });
    console.log(JSON.stringify({ finding: "F3", mode, stagePresent, originalFileGone: true, browserRestarted: true,
      freshLogin: true, recoveryActions: await resume.count(), storagePuts: puts }));
    await expect(resume).toBeVisible();
    await resume.click();
    await expect(page.getByText("Plik przeszedł walidację. Zapisano wersję.", { exact: true })).toBeVisible();
    const versions = (await admin(owner, `lessons/${lesson.id}/versions`)).versions;
    assert.equal(versions.length, 1);
    assert.equal(versions[0].id, uploadId);
    assert.equal(versions[0].sha256, fingerprint(fixture));
    assert.equal(versions[0].sizeBytes, fixture.length);
    assert.equal(puts, 1);
    await expect(resume).toHaveCount(0);
    assert.deepEqual(await recoveryRecords(page), []);
    const grant = await admin(owner, `lessons/${lesson.id}/versions/${uploadId}/download-url`, "POST", {});
    const downloaded = await fetch(grant.signedUrl, { redirect: "error" });
    assert.equal(downloaded.status, 200);
    assert.equal(fingerprint(new Uint8Array(await downloaded.arrayBuffer())), fingerprint(fixture));
    assert.equal((await admin(owner, "lessons")).lessons.find(item => item.id === lesson.id).status, "draft");
    console.log(JSON.stringify({ finding: "F3", recovered: true, versions: 1, storagePuts: puts, exactIntegrity: true, published: false }));
  } finally {
    await context?.close();
    await rm(profile, { recursive: true, force: true });
  }
});

async function interruptedUpload(exercise, { bytes = fixture, incomplete = false } = {}) {
  const owner = await ownerAccount();
  const lesson = await newLesson(owner, `F3 przypadek ${randomUUID()}`);
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const target = `**/lessons/${lesson.id}/upload-finalize`;
  let puts = 0;
  page.on("response", response => {
    if (response.request().method() === "PUT" && response.ok()) puts += 1;
  });
  try {
    await login(page, owner);
    await edit(page, lesson);
    await page.route(target, route => route.abort("failed"));
    if (incomplete) await page.route("**/storage/v1/object/upload/sign/**", route => route.abort("failed"));
    const initialized = page.waitForResponse(response => response.url().endsWith("/upload-init") && response.request().method() === "POST");
    await chooseAndUpload(page, bytes);
    const { uploadId } = await (await initialized).json();
    await expect(page.getByRole("alert")).toBeVisible();
    await page.unroute(target);
    await page.unroute("**/storage/v1/object/upload/sign/**");
    await expect(page.getByRole("button", { name: "Wznów sprawdzanie", exact: true })).toBeVisible();
    await exercise({ owner, lesson, page, uploadId, target, puts: () => puts });
  } finally {
    await browser.close();
  }
}

for (const fault of ["missing reservation", "expired reservation", "missing stage", "invalid HTML", "incomplete PUT"]) {
  test(`F3 recovery fails safely for ${fault}`, { timeout: 60_000 }, async () => {
    const invalid = Buffer.from('<!doctype html><html><head><meta charset="utf-8"></head><body><script src="https://example.invalid/active.js"></script></body></html>');
    await interruptedUpload(async ({ owner, lesson, page, uploadId, puts }) => {
      if (fault === "missing reservation") localPsql("delete from public.pending_uploads where id=:'id'::uuid;", { id: uploadId });
      if (fault === "expired reservation") localPsql("update public.pending_uploads set created_at=clock_timestamp()-interval '3 hours',expires_at=clock_timestamp()-interval '1 minute' where id=:'id'::uuid;", { id: uploadId });
      if (fault === "missing stage") {
        const deleted = await request("/storage/v1/object/lesson-staging", { method: "DELETE", headers: credentials(local.serviceKey),
          body: { prefixes: [`uploads/${uploadId}.html`] } });
        assert.equal(deleted.ok, true);
        await deleted.body?.cancel();
      }
      await page.reload();
      await login(page, owner);
      await edit(page, lesson);
      await page.getByRole("button", { name: "Wznów sprawdzanie", exact: true }).click();
      await expect(page.getByRole("alert")).toContainText("Wybierz plik ponownie.");
      await expect(page.getByRole("button", { name: "Wznów sprawdzanie", exact: true })).toHaveCount(0);
      await expect(page.getByLabel("Plik HTML", { exact: true })).toBeEnabled();
      await expect(page.getByText("Plik przeszedł walidację. Zapisano wersję.", { exact: true })).toHaveCount(0);
      assert.equal((await admin(owner, `lessons/${lesson.id}/versions`)).versions.length, 0);
      assert.deepEqual(await recoveryRecords(page), []);
      assert.equal(puts(), fault === "incomplete PUT" ? 0 : 1);
      if (fault === "invalid HTML") assert.equal(localPsql("select state from public.pending_uploads where id=:'id'::uuid;", { id: uploadId }), "failed");
      console.log(JSON.stringify({ finding: "F3", fault, recovered: false, recordCleared: true, versions: 0 }));
    }, { bytes: fault === "invalid HTML" ? invalid : fixture, incomplete: fault === "incomplete PUT" });
  });
}

test("F3 pending records are isolated by lesson, owner and backend; unauthorized owners cannot finalize", { timeout: 60_000 }, async () => {
  await interruptedUpload(async ({ owner, lesson, page, uploadId }) => {
    const otherLesson = await newLesson(owner, `F3 inna lekcja ${randomUUID()}`);
    await login(page, owner);
    await edit(page, otherLesson);
    await expect(page.getByRole("button", { name: "Wznów sprawdzanie", exact: true })).toHaveCount(0);
    assert.equal((await recoveryRecords(page)).length, 1);
    const otherOwner = await ownerAccount();
    await page.getByRole("button", { name: "Wyloguj", exact: true }).click();
    await login(page, otherOwner);
    await edit(page, lesson);
    await expect(page.getByRole("button", { name: "Wznów sprawdzanie", exact: true })).toHaveCount(0);
    const deniedOther = await edge("admin", `lessons/${lesson.id}/upload-finalize`, {
      method: "POST", token: otherOwner.token, body: { uploadId },
    });
    assert.equal(deniedOther.status, 404);
    await deniedOther.body?.cancel();
    const outsider = await ownerAccount(false);
    const deniedUnauthorized = await edge("admin", `lessons/${lesson.id}/upload-finalize`, {
      method: "POST", token: outsider.token, body: { uploadId },
    });
    assert.equal(deniedUnauthorized.status, 403);
    await deniedUnauthorized.body?.cancel();
    await login(page, owner);
    await edit(page, lesson);
    await page.getByRole("button", { name: "Wznów sprawdzanie", exact: true }).click();
    await expect(page.getByText("Plik przeszedł walidację. Zapisano wersję.", { exact: true })).toBeVisible();
    console.log(JSON.stringify({ finding: "F3", differentLessonHidden: true, differentOwnerHidden: true, unauthorizedDenied: true, originalOwnerRecovered: true }));
  });
});

test("F3 an expired Admin session retains recovery metadata through the login screen", { timeout: 60_000 }, async () => {
  await interruptedUpload(async ({ owner, lesson, page, puts }) => {
    localPsql("delete from auth.sessions where user_id=:'owner'::uuid;", { owner: owner.id });
    await page.getByRole("button", { name: "Wznów sprawdzanie", exact: true }).click();
    await expect(page.getByRole("button", { name: "Zaloguj", exact: true })).toBeVisible();
    assert.equal((await recoveryRecords(page)).length, 1);
    await authenticate(owner);
    await login(page, owner);
    await edit(page, lesson);
    await page.getByRole("button", { name: "Wznów sprawdzanie", exact: true }).click();
    await expect(page.getByText("Plik przeszedł walidację. Zapisano wersję.", { exact: true })).toBeVisible();
    assert.deepEqual(await recoveryRecords(page), []);
    assert.equal(puts(), 1);
    assert.equal((await admin(owner, `lessons/${lesson.id}/versions`)).versions.length, 1);
    console.log(JSON.stringify({ finding: "F3", expiredSessionReachedLogin: true, recordRetained: true, freshLoginRecovery: true, storagePuts: 1 }));
  });
});

test("F3 refuses to send file bytes when durable recovery metadata cannot be saved", { timeout: 60_000 }, async () => {
  const owner = await ownerAccount();
  const lesson = await newLesson(owner, `F3 brak zapisu ${randomUUID()}`);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    let puts = 0;
    page.on("request", request => { if (request.method() === "PUT") puts += 1; });
    await login(page, owner);
    await edit(page, lesson);
    await page.evaluate(() => {
      Object.defineProperty(Storage.prototype, "setItem", { value() { throw new DOMException("Storage denied", "SecurityError"); } });
    });
    await chooseAndUpload(page);
    await expect(page.getByRole("alert")).toContainText("Nie można zapisać wznowienia w tej przeglądarce. Plik nie został przesłany.");
    assert.equal(puts, 0);
    assert.deepEqual(await recoveryRecords(page), []);
    assert.equal((await admin(owner, `lessons/${lesson.id}/versions`)).versions.length, 0);
    console.log(JSON.stringify({ finding: "F3", metadataUnavailable: true, storagePuts: 0, versions: 0 }));
  } finally {
    await browser.close();
  }
});

for (const mismatch of ["sha256", "sizeBytes"]) test(`F3 rejects a recovered version with mismatched ${mismatch} and retries idempotently`, { timeout: 60_000 }, async () => {
  await interruptedUpload(async ({ owner, lesson, page, uploadId, target, puts }) => {
    await page.route(target, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      const value = await response.json();
      value.version[mismatch] = mismatch === "sha256" ? "0".repeat(64) : fixture.length + 1;
      await route.fulfill({ response, json: value });
    });
    await page.getByRole("button", { name: "Wznów sprawdzanie", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Suma kontrolna zapisanej wersji jest niezgodna");
    assert.equal((await recoveryRecords(page)).length, 1);
    await page.unroute(target);
    // Lose another successful response, then explicitly retry the same operation again.
    await page.route(target, async route => { assert.equal((await route.fetch()).status(), 200); await route.abort("failed"); });
    await page.getByRole("button", { name: "Wznów sprawdzanie", exact: true }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.getByRole("button", { name: "Wznów sprawdzanie", exact: true })).toBeEnabled();
    assert.equal((await recoveryRecords(page)).length, 1);
    await page.unroute(target);
    await page.getByRole("button", { name: "Wznów sprawdzanie", exact: true }).click();
    await expect(page.getByText("Plik przeszedł walidację. Zapisano wersję.", { exact: true })).toBeVisible();
    assert.deepEqual(await recoveryRecords(page), []);
    const versions = (await admin(owner, `lessons/${lesson.id}/versions`)).versions;
    assert.equal(versions.length, 1);
    assert.equal(versions[0].id, uploadId);
    assert.equal(versions[0].sha256, fingerprint(fixture));
    assert.equal(versions[0].sizeBytes, fixture.length);
    assert.equal(puts(), 1);
    console.log(JSON.stringify({ finding: "F3", mismatch, refusedMismatch: true, repeatedRecovery: true, versions: 1, storagePuts: 1 }));
  });
});

test("F3 recovering an older finalized upload preserves newest-first history and older-version publication confirmation", { timeout: 60_000 }, async () => {
  await interruptedUpload(async ({ owner, lesson, page, uploadId, target }) => {
    // The first browser lost its result; another authorized tab then saved a newer version.
    const first = (await admin(owner, `lessons/${lesson.id}/upload-finalize`, "POST", { uploadId })).version;
    const newer = await upload(owner, lesson, Buffer.from(fixture.toString().replace("</body>", "<p hidden>Nowa wersja</p></body>")));
    assert.equal(first.versionNumber, 1);
    assert.equal(newer.versionNumber, 2);
    await page.reload();
    await login(page, owner);
    await edit(page, lesson);
    await page.getByRole("button", { name: "Wznów sprawdzanie", exact: true }).click();
    await expect(page.getByText("Plik przeszedł walidację. Zapisano wersję.", { exact: true })).toBeVisible();
    await expect(page.getByRole("article", { name: "Wersja 2", exact: true })).toBeVisible();
    await expect(page.getByRole("article", { name: "Wersja 1", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Historia wersji", exact: true }).click();
    await page.getByRole("article", { name: "Wersja 1", exact: true })
      .getByRole("button", { name: "Opublikuj tę wersję", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Opublikować ponownie wersję 1?", exact: true })).toBeVisible();
    assert.equal((await admin(owner, "lessons")).lessons.find(item => item.id === lesson.id).status, "draft");
    assert.equal((await admin(owner, `lessons/${lesson.id}/versions`)).versions.length, 2);
    await page.unroute(target);
    console.log(JSON.stringify({ finding: "F3", olderRecovered: true, latestVersion: 2, publicationConfirmationPreserved: true, versions: 2 }));
  });
});
