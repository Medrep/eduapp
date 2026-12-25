import { expect, type Page } from "@playwright/test";

// Override only the elapsed-time source. Networking, IndexedDB and application timers remain real.
export async function verifyUsage(admin: Page, child: Page, title: string, familyId: string, deviceId: string) {
  const size = child.viewportSize()!;
  const button = (name: string) => child.getByRole("button", { name, exact: true });
  const row = child.getByRole("listitem").filter({ has: child.getByRole("heading", { name: title, exact: true }) });
  await child.evaluate(() => {
    Object.defineProperty(performance, "now", { configurable: true, value: () => 0 });
  });
  const tick = (ms: number, hidden: boolean) => child.evaluate(({ ms, hidden }) => {
    Object.defineProperty(performance, "now", { configurable: true, value: () => ms });
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new Event("visibilitychange"));
  }, { ms, hidden });
  const pending = () => child.evaluate(() => new Promise<number[]>((resolve, reject) => {
    const open = indexedDB.open("mojanauka-usage");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction("pending").objectStore("pending").getAll();
      read.onsuccess = () => { resolve(read.result.map(r => r.activeMs).sort((a,b) => a-b)); db.close(); };
    };
  }));
  const enter = async () => {
    await row.getByRole("button", { name: "Otwórz lekcję" }).click();
    await expect(child.locator("iframe.proof-frame").contentFrame().locator("iframe").contentFrame()
      .locator(".slide.active")).toBeVisible();
  };
  await enter();
  await expect.poll(pending).toEqual([0]);
  await tick(3000, false);
  const online = child.waitForResponse(r => r.url().endsWith("/analytics/sessions") && r.request().method() === "POST");
  await button("Wróć do biblioteki").click();
  expect((await online).status()).toBe(200);
  await expect.poll(pending).toEqual([]);
  await child.context().setOffline(true);
  await enter();
  await expect.poll(pending).toEqual([0]);
  await tick(5000, true);
  await tick(35000, false);
  await child.setViewportSize({ width: size.height, height: size.width });
  await tick(40000, false);
  await button("Wróć do biblioteki").click();
  await expect.poll(pending).toEqual([7000]);
  await enter();
  await expect.poll(pending).toEqual([0, 7000]);
  await tick(45000, false);
  await button("Wróć do biblioteki").click();
  await expect.poll(pending).toEqual([5000, 7000]);
  await child.setViewportSize(size);
  await child.evaluate(() => { Reflect.deleteProperty(performance, "now"); Reflect.deleteProperty(document, "hidden"); });
  const pattern = "**/device/v1/analytics/sessions";
  let replayed = false;
  await child.route(pattern, async route => {
    if (route.request().method() !== "POST") return route.continue();
    const first = await route.fetch();
    const second = await route.fetch();
    replayed = first.status() === 200 && second.status() === 200 &&
      (await first.json()).accepted.length === 2 && (await second.json()).accepted.length === 2;
    await route.fulfill({ response: second });
  });
  await child.context().setOffline(false);
  await expect.poll(pending).toEqual([]);
  expect(replayed).toBe(true);
  await child.unroute(pattern);
  await admin.getByRole("button", { name: "Lekcje", exact: true }).click();
  const entry = admin.getByRole("row").filter({ has: admin.getByRole("rowheader", { name: title, exact: true }) });
  await expect(entry.locator(".usage-views")).toContainText("3");
  await expect(entry.locator(".usage-time")).toContainText("15 s");
  await admin.getByLabel("Sortowanie").selectOption("activeMs");
  await admin.getByRole("searchbox").fill(title.split(" ")[0]!);
  await expect(admin.getByRole("rowheader").first()).toHaveText(title);
  await admin.getByLabel("Sortowanie").selectOption("views");
  await expect(admin.getByRole("rowheader").first()).toHaveText(title);
  await entry.getByRole("button", { name: /^Statystyki:/ }).click();
  await expect(admin.locator(".session-list li")).toHaveCount(3);
  await expect(admin.locator(".usage-summary dd").nth(2)).toHaveText("5 s");
  await admin.getByRole("button", { name: "Aktywność" }).click();
  await admin.getByRole("button", { name: "Odśwież dane" }).click();
  await admin.getByRole("combobox", { name: "Rodzina", exact: true }).selectOption(familyId);
  await admin.getByRole("combobox", { name: "Urządzenie", exact: true }).selectOption(deviceId);
  await expect(admin.getByLabel("Okres")).toHaveValue("7");
  await admin.getByLabel("Okres").selectOption("30");
  await admin.getByRole("combobox", { name: "Przedmiot", exact: true }).selectOption({ label: "Przyroda" });
  await expect(admin.locator(".usage-summary dd")).toHaveText(["15 s", "3", "1", "1"]);
  await expect(admin.locator(".usage-bars").last()).toContainText(title);
  console.log(JSON.stringify({ views: 3, seconds: 15, hiddenSecondsExcluded: 30, replayed, deviceAndFamilyFiltered: true }));
}
