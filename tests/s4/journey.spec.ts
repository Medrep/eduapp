import { verifyUsage } from "./analytics.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { devices, expect, test, type BrowserContext, type Page, type Response } from "@playwright/test";
import { type AdminLesson } from "../../packages/contracts/src/admin.ts";
import { isCatalog, isPairReply } from "../../packages/contracts/src/device.ts";
import { playFixture } from "../browser/fixture-interaction.ts";

const original = readFileSync(new URL("../../fixtures/rocks-soil.html", import.meta.url));
const originalDigest = "7590b609c72a5e454887707ed16a5e3de6bec759ea1fc2e88247f9654265566c";
const staging = process.env.MOJA_S4_TARGET === "staging";
const adminOrigin = staging ? "https://moja-nauka-admin-staging.vercel.app" : "http://127.0.0.1:4174";
const childOrigin = staging ? "https://moja-nauka-child-staging.vercel.app" : "http://127.0.0.1:4173";
const tag = process.env.MOJA_S4_RUN_ID;
const owner = process.env.MOJA_S4_OWNER_EMAIL;
const password = process.env.MOJA_S4_OWNER_PASSWORD;
const backend = process.env.VITE_SUPABASE_URL;

if (!tag || !owner || !password || !backend) throw new Error("Run the S4 test with its disposable test provisioner.");

const lessonTitle = tag + " skały i gleba";
const otherTitle = tag + " bez zmian";
const familyLabel = tag + " rodzina";
const excludedFamilyLabel = tag + " rodzina wykluczona";
const deviceLabel = tag + " tablet";
const excludedDeviceLabel = tag + " tablet wykluczony";
const version2 = Buffer.from(original.toString("utf8").replace("</body>", "<p id=\"s4-second-version\" hidden>Wersja druga</p></body>"));
const otherFile = Buffer.from("<!doctype html><html lang=pl><head><meta charset=utf-8><meta name=viewport content=\"width=device-width, initial-scale=1\"><title>Lekcja</title></head><body><h1>Lekcja bez zmian</h1></body></html>");

function button(page: Page, name: string | RegExp) {
  return page.getByRole("button", { name, exact: typeof name === "string" });
}

function edgeReply(page: Page, suffix: string, method: string) {
  return page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === backend && url.pathname.endsWith(suffix) && response.request().method() === method;
  }, { timeout: 25_000 });
}

async function safeStatus(response: Response, expected: number, label: string) {
  expect(response.status(), label).toBe(expected);
  const providerId = (await response.headerValue("sb-request-id")) ?? undefined;
  console.log(JSON.stringify({ check: label, status: expected, providerId }));
}

async function signIn(page: Page) {
  await checkShell(await page.goto(adminOrigin), adminOrigin);
  await page.getByLabel("E-mail", { exact: true }).fill(owner!);
  await page.getByLabel("Hasło", { exact: true }).fill(password!);
  const authorized = edgeReply(page, "/admin/v1/subjects", "GET");
  await button(page, "Zaloguj").click();
  await safeStatus(await authorized, 200, "active owner authorization");
}

async function checkShell(response: Response | null, origin: string) {
  expect(response?.status()).toBe(200);
  const csp = await response?.headerValue("content-security-policy");
  expect(csp).toContain("script-src 'self';");
  expect(csp).toContain("connect-src 'self' " + backend + ";");
  expect(csp).toContain("frame-src " + origin + "/__viewer/");
  expect(csp).toContain("frame-ancestors 'none';");
  expect(await response?.headerValue("referrer-policy")).toBe("no-referrer");
}

async function expectOriginalSource(page: Page) {
  const inner = page.locator("iframe.proof-frame").contentFrame().locator("iframe");
  const source = await inner.getAttribute("srcdoc") ?? "";
  expect(Buffer.byteLength(source)).toBe(original.length);
  expect(createHash("sha256").update(source).digest("hex")).toBe(originalDigest);
}

async function openLesson(page: Page, title: string) {
  const row = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
  await row.getByRole("button", { name: "Otwórz lekcję" }).click();
  return lessonFrame(page);
}

async function lessonFrame(page: Page) {
  const external = page.locator("iframe.proof-frame").contentFrame().locator("iframe");
  await expect(external).toHaveAttribute("sandbox", "allow-scripts");
  await expect(external).toHaveAttribute("srcdoc", /.+/);
  const frame = await (await external.elementHandle())?.contentFrame();
  if (!frame) throw new Error("The opaque lesson frame did not mount.");
  expect(await frame.evaluate(() => {
    try { return { origin: self.origin, parentReadable: Boolean(parent.document) }; }
    catch { return { origin: self.origin, parentReadable: false }; }
  })).toEqual({ origin: "null", parentReadable: false });
  return frame;
}

function previewCount(page: Page) {
  return page.evaluate(() => new Promise<number>((resolve, reject) => {
    const open = indexedDB.open("mojanauka-admin-preview-v1");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("previewBytes");
      const count = tx.objectStore("previewBytes").count();
      tx.oncomplete = () => { db.close(); resolve(count.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }));
}

function closeChild(page: Page) {
  return button(page, "Wróć do biblioteki").click();
}

async function ready(page: Page, downloaded: number, total: number) {
  await expect(page.getByText(`Dostępne offline: ${downloaded} z ${total}`, { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Synchronizacja · Pobieranie lekcji", { exact: true })).toHaveCount(0);
}

function observeDownloads(context: BrowserContext) {
  const versions: string[] = [];
  context.on("response", response => {
    const url = new URL(response.url());
    if (url.origin !== backend || response.request().method() !== "GET" || !response.ok()) return;
    const match = /\/storage\/v1\/object\/sign\/lesson-bundles\/lessons\/[^/]+\/versions\/([^/]+)\.html$/.exec(url.pathname);
    if (match?.[1]) versions.push(match[1]);
  });
  return versions;
}

async function upload(page: Page, input: Buffer, name: string) {
  const finalize = edgeReply(page, "/upload-finalize", "POST");
  const put = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === backend && url.pathname.includes("/upload/sign/lesson-staging/") &&
      response.request().method() === "PUT";
  });
  await page.getByLabel("Plik HTML", { exact: true }).setInputFiles({ name, mimeType: "text/html", buffer: input });
  await button(page, "Prześlij i sprawdź").click();
  const transferred = await put;
  await safeStatus(transferred, 200, "private signed upload");
  const headers = await transferred.request().allHeaders();
  expect(Boolean(headers.authorization || headers.apikey || headers.cookie), "Storage upload is credentialless").toBe(false);
  const completed = await finalize;
  await safeStatus(completed, 200, "server validation and finalization");
  const version = (await completed.json()).version;
  expect(version.sha256).toBe(createHash("sha256").update(input).digest("hex"));
  expect(version.sizeBytes).toBe(input.length);
  expect(version.validationReport.valid).toBe(true);
  return version as { id: string; versionNumber: number; sha256: string };
}

async function navigate(page: Page, name: string) {
  await button(page, name).click();
}

async function manageSubject(page: Page) {
  const initialName = tag + " przedmiot";
  const editedName = tag + " przedmiot zmieniony";
  await navigate(page, "Przedmioty");
  await navigate(page, "Nowy przedmiot");
  const name = page.getByLabel("Nazwa przedmiotu");
  const slug = page.getByLabel("Identyfikator URL");
  for (const [label, expected] of [
    ["Fotografia", "fotografia"], ["Język polski", "jezyk-polski"], ["Historia sztuki", "historia-sztuki"],
    ["Zajęcia techniczne", "zajecia-techniczne"], ["  Łamigłówki... / --  ŻÓŁĆ! ", "lamiglowki-zolc"],
    ["A".repeat(60), "a".repeat(50)], ["!?", ""],
  ] as const) {
    await name.fill(label);
    await expect(slug).toHaveValue(expected);
  }
  await navigate(page, "Dodaj przedmiot");
  await expect(page.getByText(/Podaj identyfikator URL/)).toBeVisible();
  await name.fill("Przyroda");
  await navigate(page, "Dodaj przedmiot");
  await expect(page.getByText(/identyfikator URL jest już zajęty/)).toBeVisible();
  await slug.fill("bad slug");
  await navigate(page, "Dodaj przedmiot");
  await expect(page.getByText(/Podaj identyfikator URL/)).toBeVisible();
  await slug.fill(tag!);
  await name.fill(initialName);
  await expect(slug).toHaveValue(tag!);
  const created = edgeReply(page, "/admin/v1/subjects", "POST");
  await navigate(page, "Dodaj przedmiot");
  await safeStatus(await created, 201, "subject created");
  await page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: initialName, exact: true }) })
    .getByRole("button", { name: "Edytuj przedmiot" }).click();
  await page.getByLabel("Nazwa przedmiotu").fill(editedName);
  await expect(slug).toHaveValue(tag!);
  await expect(slug).not.toBeEditable();
  const { subject: { id } } = await (await created).json();
  const edited = edgeReply(page, "/subjects/" + id, "PATCH");
  await navigate(page, "Zapisz przedmiot");
  const updated = await edited;
  await safeStatus(updated, 200, "subject edited");
  expect(updated.request().postDataJSON()).not.toHaveProperty("slug");
  const archived = edgeReply(page, "/subjects/" + id, "PATCH");
  const subject = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: editedName, exact: true }) });
  await subject.getByRole("button", { name: "Archiwizuj przedmiot" }).click();
  await confirm(page, /^Archiwizować przedmiot/, "Archiwizuj przedmiot");
  await safeStatus(await archived, 200, "subject archived");
  await expect(subject.getByText(/W archiwum/)).toBeVisible();
}

async function createFamily(page: Page, label: string) {
  await navigate(page, "Rodziny i urządzenia");
  await navigate(page, "Dodaj rodzinę");
  const response = edgeReply(page, "/admin/v1/families", "POST");
  await page.getByLabel("Nazwa rodziny", { exact: true }).fill(label);
  await navigate(page, "Dodaj rodzinę");
  const created = await response;
  await safeStatus(created, 201, "family created: " + label);
  return (await created.json()).family.id as string;
}

async function selectFamily(page: Page, label: string) {
  const region = page.getByRole("region", { name: "Rodziny i urządzenia", exact: true });
  const picker = region.getByRole("combobox", { name: "Rodzina", exact: true });
  const familyButton = region.getByRole("button", { name: label + " Liczba urządzeń:", exact: false });
  await expect(picker.or(familyButton)).toBeVisible();
  if (await picker.isVisible()) await picker.selectOption({ label });
  else await familyButton.click();
  return region.getByRole("article", { name: label, exact: true });
}

async function issueCode(page: Page, label: string) {
  const family = await selectFamily(page, label);
  const response = edgeReply(page, "/pairing-codes", "POST");
  await family.getByRole("button", { name: "Wygeneruj kod", exact: true }).click();
  const issued = await response;
  await safeStatus(issued, 200, "pairing code issued");
  const { code } = await issued.json();
  expect(typeof code === "string" && /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(code)).toBe(true);
  await expect.poll(async () => (await family.getByLabel("Kod parowania").textContent()) === code).toBe(true);
  return code as string;
}

async function createLesson(page: Page, title: string, visibility: "all" | "selected", familyId: string) {
  await navigate(page, "Lekcje");
  await navigate(page, "Nowa lekcja");
  await page.getByLabel("Tytuł", { exact: true }).fill(title);
  await page.getByRole("combobox", { name: "Przedmiot", exact: true }).selectOption({ label: "Przyroda" });
  if (visibility === "all") await page.getByLabel("Udostępnij").selectOption("all");
  else {
    const defaultFamily = page.getByRole("checkbox", { name: "Dom", exact: true });
    await expect(defaultFamily).toBeChecked();
    await defaultFamily.uncheck();
    await page.getByRole("checkbox", { name: familyLabel, exact: true }).check();
  }
  const response = edgeReply(page, "/admin/v1/lessons", "POST");
  await navigate(page, "Zapisz szkic");
  if (visibility === "all") await confirm(page, "Udostępnić wszystkim rodzinom?", "Zapisz dla wszystkich rodzin");
  const created = await response;
  await safeStatus(created, 201, "draft created with visibility " + visibility);
  const { lesson } = await created.json() as { lesson: AdminLesson };
  expect(lesson.status).toBe("draft");
  expect(lesson.visibility).toBe(visibility);
  expect(lesson.familyIds).toEqual(visibility === "all" ? [] : [familyId]);
  return lesson;
}

function lessonRow(page: Page, title: string) {
  return page.getByRole("row").filter({ has: page.getByRole("rowheader", { name: title, exact: true }) });
}

async function selectLesson(page: Page, title: string) {
  await navigate(page, "Lekcje");
  await lessonRow(page, title).getByRole("button", { name: `Edytuj lekcję: ${title}`, exact: true }).click();
}

function versionRow(page: Page, n: number) {
  return page.getByRole("article", { name: `Wersja ${n}`, exact: true });
}

async function confirm(page: Page, title: string | RegExp, action: string) {
  const dialog = page.getByRole("dialog", { name: title });
  await dialog.getByRole("button", { name: action, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

function publishButton(page: Page, n: number) {
  return versionRow(page, n).getByRole("button", { name: "Opublikuj tę wersję", exact: true });
}

async function expectPublicationBlocked(page: Page, n: number) {
  await expect(page.getByText("Zapisz zmiany w danych lekcji przed publikacją wersji.", { exact: true })).toBeVisible();
  const action = publishButton(page, n);
  await expect(action).toBeDisabled();
  await action.dispatchEvent("click");
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

async function publish(page: Page, n: number, versionId: string, saved: AdminLesson, older = false) {
  const response = edgeReply(page, "/publish", "POST");
  await publishButton(page, n).click();
  if (older) await confirm(page, `Opublikować ponownie wersję ${n}?`, "Opublikuj wersję");
  const published = await response;
  await safeStatus(published, 200, "publish version " + n);
  expect(published.request().postDataJSON()).toEqual({ versionId, expectedUpdatedAt: saved.updatedAt });
  const { lesson } = await published.json() as { lesson: AdminLesson };
  expect(lesson.status).toBe("published");
  expect(lesson.activeVersionId).toBe(versionId);
  expect(lesson.visibility).toBe(saved.visibility);
  expect(lesson.familyIds).toEqual(saved.familyIds);
  return lesson;
}

async function manualSync(page: Page, status = 200) {
  await navigate(page, "Ustawienia i pomoc");
  const [response] = await Promise.all([
    edgeReply(page, "/device/v1/catalog", "GET"),
    button(page, /^(Synchronizuj teraz|Spróbuj ponownie)$/).click(),
  ]);
  await safeStatus(response, status, status === 200 ? "authorized complete catalog snapshot" :
    "revoked device rejected while retaining installed content");
  await navigate(page, "Ustawienia — wróć");
}

async function openSubject(page: Page) {
  await button(page, /Przyroda/).click();
}

async function saveLesson(page: Page, id: string, expectedStatus = 200) {
  const saved = edgeReply(page, "/lessons/" + id, "PATCH");
  await navigate(page, "Zapisz zmiany");
  const response = await saved;
  await safeStatus(response, expectedStatus, "save lesson metadata and audience");
  return response;
}

async function pairDevice(page: Page, code: string, label: string, familyId: string) {
  await page.getByLabel("Kod połączenia").fill(code);
  await page.getByLabel(/Nazwa urządzenia/).fill(label);
  const pair = edgeReply(page, "/device/v1/pair", "POST");
  const initialCatalog = edgeReply(page, "/device/v1/catalog", "GET");
  await navigate(page, "Połącz urządzenie");
  const paired = await pair;
  await safeStatus(paired, 200, "device paired: " + label);
  const identity: unknown = await paired.json();
  if (!isPairReply(identity)) throw new Error("Invalid response from device pairing.");
  expect(identity.familyId).toBe(familyId);
  const catalogResponse = await initialCatalog;
  await safeStatus(catalogResponse, 200, "initial device catalog: " + label);
  const catalog: unknown = await catalogResponse.json();
  if (!isCatalog(catalog)) throw new Error("Invalid response from device catalog.");
  expect(catalog.family.id).toBe(familyId);
  return { identity, catalog };
}

async function expectDownloadDenied(token: string, lessonId: string, versionId: string, status: number, label: string) {
  const response = await fetch(backend + "/functions/v1/device-api/device/v1/download-url", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(25_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: childOrigin },
    body: JSON.stringify({ lessonId, versionId }),
  });
  expect(response.status, label).toBe(status);
  expect(Object.keys(await response.json())).toEqual(["error"]);
  console.log(JSON.stringify({ check: label, status }));
}

async function exerciseOwnerAndChild(admin: Page, child: Page, excludedChild: Page, touch: boolean) {
  const childContext = child.context();
  const downloads = observeDownloads(childContext);
  const excludedDownloads = observeDownloads(excludedChild.context());
  const publicationRequests: string[] = [];
  admin.on("request", request => {
    const url = new URL(request.url());
    if (url.origin === backend && request.method() === "POST" && url.pathname.endsWith("/publish")) {
      publicationRequests.push(url.pathname);
    }
  });
  await manageSubject(admin);
  const familyId = await createFamily(admin, familyLabel);
  const excludedFamilyId = await createFamily(admin, excludedFamilyLabel);
  const draft = await createLesson(admin, lessonTitle, "all", familyId);
  const v1 = await upload(admin, original, "rocks-soil.html");
  const originalPreview = versionRow(admin, 1).getByRole("button", { name: "Podgląd", exact: true });
  await originalPreview.click();
  const adminV1 = await lessonFrame(admin);
  await expect(adminV1.locator(".slide")).toHaveCount(12);
  await expectOriginalSource(admin);
  await navigate(admin, "Zamknij podgląd");
  await expect(admin.locator("iframe.proof-frame")).toHaveCount(0);
  await expect.poll(() => previewCount(admin)).toBe(0);
  const audience = admin.getByLabel("Udostępnij");
  await expect(audience).toHaveValue("all");
  await audience.selectOption("selected");
  await expectPublicationBlocked(admin, 1);
  const assignedFamily = admin.getByRole("checkbox", { name: familyLabel, exact: true });
  await assignedFamily.check();
  const titleField = admin.getByLabel("Tytuł", { exact: true });
  await titleField.fill("   ");
  await saveLesson(admin, draft.id, 400);
  await expect(admin.getByRole("alert")).toBeVisible();
  await expect(assignedFamily).toBeChecked();
  await expect(titleField).toHaveValue("   ");
  await navigate(admin, "Odśwież dane");
  await confirm(admin, "Odrzucić niezapisane zmiany?", "Anuluj");
  await expectPublicationBlocked(admin, 1);
  expect(publicationRequests).toHaveLength(0);
  await titleField.fill(lessonTitle);
  const audienceSave = await saveLesson(admin, draft.id);
  const { lesson: savedAudience } = await audienceSave.json() as { lesson: AdminLesson };
  expect(savedAudience).toMatchObject({ status: "draft", visibility: "selected", familyIds: [familyId] });
  expect(savedAudience.updatedAt).not.toBe(draft.updatedAt);
  const firstPublication = await publish(admin, 1, v1.id, savedAudience);
  await navigate(admin, "Wróć do listy lekcji");
  const publishedRow = lessonRow(admin, lessonTitle);
  await expect(publishedRow.getByRole("cell", { name: "Opublikowana", exact: true })).toBeVisible();
  await expect(publishedRow.getByRole("cell", { name: new RegExp(`^(?:Aktywna wersja: )?${v1.id.slice(0, 8)}…$`) })).toBeVisible();
  await expect(publishedRow.getByRole("cell", { name: new RegExp(`^(?:Rodziny: )?${familyLabel}$`) })).toBeVisible();
  const otherDraft = await createLesson(admin, otherTitle, "selected", familyId);
  const unchanged = await upload(admin, otherFile, "unchanged.html");
  const otherPublished = await publish(admin, 1, unchanged.id, otherDraft);

  await navigate(admin, "Rodziny i urządzenia");
  const code = await issueCode(admin, familyLabel);
  await checkShell(await child.goto(childOrigin), childOrigin);
  const blocked = await child.evaluate(async endpoint => {
    try { await fetch(endpoint + "/functions/v1/admin-api/admin/v1/subjects", { credentials: "omit" }); return false; }
    catch { return true; }
  }, backend!);
  expect(blocked).toBe(true);
  const authorized = await pairDevice(child, code, deviceLabel, familyId);
  expect(authorized.catalog.lessons.map(lesson => lesson.id).sort()).toEqual([draft.id, otherDraft.id].sort());
  await ready(child, 2, 2);
  expect(new Set(downloads)).toEqual(new Set([v1.id, unchanged.id]));
  expect(downloads).toHaveLength(2);
  await checkShell(await excludedChild.goto(childOrigin), childOrigin);
  const excluded = await pairDevice(excludedChild, await issueCode(admin, excludedFamilyLabel), excludedDeviceLabel, excludedFamilyId);
  expect(excluded.catalog.lessons.map(lesson => lesson.id)).not.toContain(draft.id);
  await expect(excludedChild.getByText("Nie ma jeszcze lekcji.", { exact: true })).toBeVisible();
  expect(excludedDownloads).toHaveLength(0);
  await expectDownloadDenied(excluded.identity.deviceToken, draft.id, v1.id, 404, "excluded device denied initial version grant");
  const worker = await child.evaluate(() => navigator.serviceWorker.controller?.scriptURL);
  expect(worker).toBeTruthy();

  expect(otherDraft.sortOrder).toBeGreaterThan(draft.sortOrder!);
  const titles = child.locator(".lesson-card h2");
  await openSubject(child);
  await expect(titles).toHaveText([lessonTitle, otherTitle]);
  if (!staging) {
    await verifyUsage(admin, child, lessonTitle, familyId, authorized.identity.deviceId);
    expect(downloads).toHaveLength(2);
  }
  await navigate(child, "Wróć do przedmiotów");
  let start = downloads.length;
  await selectLesson(admin, otherTitle);
  await admin.getByLabel("Kolejność", { exact: true }).fill("0");
  const reordered = (await (await saveLesson(admin, otherDraft.id)).json()).lesson;
  expect(reordered).toMatchObject({ sortOrder: 0, activeVersionId: unchanged.id, status: "published" });
  await navigate(admin, "Wróć do listy lekcji");
  await admin.getByRole("combobox", { name: "Przedmiot", exact: true }).selectOption({ label: "Przyroda" });
  await admin.getByRole("searchbox").fill(tag!);
  await expect(admin.getByRole("rowheader")).toHaveText([otherTitle, lessonTitle]);
  await expect(lessonRow(admin, otherTitle)).toContainText("Kolejność: 0");
  await manualSync(child);
  await ready(child, 2, 2);
  expect(downloads.slice(start)).toHaveLength(0);
  await childContext.setOffline(true);
  await child.reload();
  await ready(child, 2, 2);
  await openSubject(child);
  await expect(titles).toHaveText([otherTitle, lessonTitle]);
  expect(downloads.slice(start)).toHaveLength(0);
  const originalOffline = await openLesson(child, lessonTitle);
  await expectOriginalSource(child);
  await playFixture(originalOffline, touch);
  await closeChild(child);
  await navigate(child, "Wróć do przedmiotów");
  await childContext.setOffline(false);
  await ready(child, 2, 2);
  await child.evaluate(() => {
    const marker = document.documentElement.dataset;
    marker.s4ControllerChanged = "false";
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      marker.s4ControllerChanged = "true";
    }, { once: true });
  });

  await selectLesson(admin, lessonTitle);
  const v2 = await upload(admin, version2, "rocks-soil-v2.html");
  expect(v2.versionNumber).toBe(2);
  await signIn(admin);
  await selectLesson(admin, lessonTitle);
  await navigate(admin, "Historia wersji");
  const retainedPreviews = await previewCount(admin);
  const olderGrant = edgeReply(admin, "/download-url", "POST");
  await versionRow(admin, 1).getByRole("button", { name: "Podgląd", exact: true }).click();
  await safeStatus(await olderGrant, 200, "owner private URL for older version");
  await expect((await lessonFrame(admin)).locator(".slide")).toHaveCount(12);
  await expectOriginalSource(admin);
  await expect.poll(() => previewCount(admin)).toBe(retainedPreviews + 1);
  await navigate(admin, "Zamknij podgląd");
  await expect(admin.locator("iframe.proof-frame")).toHaveCount(0);
  await expect.poll(() => previewCount(admin)).toBe(retainedPreviews);

  start = downloads.length;
  const secondPublication = await publish(admin, 2, v2.id, firstPublication);
  await manualSync(child);
  await ready(child, 2, 2);
  expect(downloads.slice(start)).toEqual([v2.id]);
  await openSubject(child);
  await expect((await openLesson(child, lessonTitle)).locator("#s4-second-version")).toHaveCount(1);
  await closeChild(child);
  await navigate(child, "Wróć do przedmiotów");
  expect(await child.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(worker);

  start = downloads.length;
  await navigate(admin, "Wróć do danych lekcji");
  const excludedAssignment = admin.getByRole("checkbox", { name: excludedFamilyLabel, exact: true });
  await excludedAssignment.check();
  await navigate(admin, "Historia wersji");
  await expectPublicationBlocked(admin, 1);
  expect(publicationRequests).toHaveLength(3);
  await navigate(admin, "Wróć do danych lekcji");
  await expect(excludedAssignment).toBeChecked();
  await excludedAssignment.uncheck();
  const { lesson: unchangedAudience } = await (await saveLesson(admin, draft.id)).json() as { lesson: AdminLesson };
  expect(unchangedAudience.familyIds).toEqual([familyId]);
  await admin.getByLabel("Opis (opcjonalnie)").fill("Opis sprawdzony podczas wycofania wersji.");
  await navigate(admin, "Historia wersji");
  await expectPublicationBlocked(admin, 1);
  expect(publicationRequests).toHaveLength(3);
  await navigate(admin, "Wróć do danych lekcji");
  const metadataSave = await saveLesson(admin, draft.id);
  expect(metadataSave.request().postDataJSON().expectedUpdatedAt).toBe(unchangedAudience.updatedAt);
  expect(unchangedAudience.updatedAt).not.toBe(secondPublication.updatedAt);
  const { lesson: savedMetadata } = await metadataSave.json() as { lesson: AdminLesson };
  expect(savedMetadata.description).toBe("Opis sprawdzony podczas wycofania wersji.");
  await navigate(admin, "Historia wersji");
  await publish(admin, 1, v1.id, savedMetadata, true);
  expect(publicationRequests).toHaveLength(4);
  await expectDownloadDenied(excluded.identity.deviceToken, draft.id, v1.id, 404, "excluded device denied rollback version grant");
  await manualSync(child);
  await ready(child, 2, 2);
  expect(downloads.slice(start).every(id => id === v1.id)).toBe(true);
  await openSubject(child);
  const rolledBack = await openLesson(child, lessonTitle);
  await expect(rolledBack.locator("#s4-second-version")).toHaveCount(0);
  await expect(rolledBack.locator(".slide")).toHaveCount(12);
  await closeChild(child);
  await navigate(child, "Wróć do przedmiotów");
  expect(await child.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(worker);
  await expect(child.locator("html")).toHaveAttribute("data-s4-controller-changed", "false");

  const unpublication = edgeReply(admin, "/unpublish", "POST");
  await navigate(admin, "Wróć do danych lekcji");
  await navigate(admin, "Ukryj lekcję");
  await confirm(admin, "Ukryć lekcję w katalogu dzieci?", "Ukryj lekcję");
  await safeStatus(await unpublication, 200, "unpublish with optimistic revision");
  await manualSync(child);
  await ready(child, 1, 1);
  await openSubject(child);
  await expect(child.getByRole("heading", { name: otherTitle, exact: true })).toBeVisible();
  await expect(child.getByRole("heading", { name: lessonTitle, exact: true })).toHaveCount(0);

  await navigate(admin, "Rodziny i urządzenia");
  const family = await selectFamily(admin, familyLabel);
  const device = family.getByRole("listitem", { name: deviceLabel, exact: true });
  const revoke = edgeReply(admin, "/revoke", "POST");
  await device.getByRole("button", { name: "Unieważnij dostęp", exact: true }).click();
  const revokeTitle = `Unieważnić dostęp urządzenia „${deviceLabel}”?`;
  const warning = admin.getByRole("dialog", { name: revokeTitle });
  await expect(warning).toContainText(/zdalnie usunąć/);
  await expect(warning).toContainText(/podpisany adres pobierania.*do wygaśnięcia/);
  await confirm(admin, revokeTitle, "Unieważnij dostęp");
  await safeStatus(await revoke, 200, "device revoked after showing both limitations");
  await expect(device).toContainText("Dostęp cofnięty");
  await expectDownloadDenied(authorized.identity.deviceToken, otherPublished.id, unchanged.id, 403, "revoked device denied a new grant for an otherwise visible lesson");
  await manualSync(child, 403);
  await expect(child.getByText(/Pobrane lekcje pozostają dostępne offline/)).toBeVisible();
  await childContext.setOffline(true);
  await child.reload();
  await openSubject(child);
  await expect((await openLesson(child, otherTitle)).getByRole("heading", { name: "Lekcja bez zmian" })).toBeVisible();
  await navigate(admin, "Wyloguj");
  await expect(button(admin, "Zaloguj")).toBeVisible();
  expect(retainedPreviews).toBe(1);
  await admin.clock.fastForward(11 * 60_000);
  await expect.poll(() => previewCount(admin)).toBe(0);
  console.log(JSON.stringify({ initialTransfers: 2, unchangedTransfers: 0, changedTransfers: 1,
    rollbackUnexpectedTransfers: 0, sameWorker: true, olderVersionPrivatePreview: true, closeAndExpiryCleanup: true, crossOriginAdminDenied: true,
    exactOriginalBytes: original.length, exactOriginalSha256: originalDigest }));
}

test("owner-to-child original fixture, offline, incremental update and rollback", async ({ browser, hasTouch }) => {
  expect(original.length).toBe(333_033);
  expect(createHash("sha256").update(original).digest("hex")).toBe(originalDigest);
  expect(version2.length).toBeGreaterThan(original.length);
  const adminContext = await browser.newContext();
  const childContext = await browser.newContext(hasTouch ? { ...devices["Galaxy Tab S4"] } : {});
  const excludedContext = await browser.newContext();
  try {
    const admin = await adminContext.newPage();
    await admin.clock.install();
    const child = await childContext.newPage();
    const excludedChild = await excludedContext.newPage();
    await signIn(admin);
    await exerciseOwnerAndChild(admin, child, excludedChild, Boolean(hasTouch));
    console.log(JSON.stringify({ engine: browser.browserType().name(), version: browser.version(), emulatedTablet: hasTouch,
      backend, originSplit: new URL(admin.url()).origin !== new URL(child.url()).origin, originalDigest, originalBytes: original.length }));
  } finally {
    await Promise.all([adminContext.close(), childContext.close(), excludedContext.close()]);
  }
});
