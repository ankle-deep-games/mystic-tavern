import { expect, test, type Browser, type Page } from "@playwright/test";

async function newTraveler(browser: Browser, name: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("/");
  await page.getByLabel("Traveler name").fill(name);
  return { context, page };
}

async function lockRound(page: Page, abilityName: RegExp) {
  if (await page.getByText("You have fallen", { exact: true }).isVisible()) return;
  const ability = page.getByRole("button", { name: abilityName });
  await ability.click();
  await page.getByRole("button", { name: /Lock action|Change locked action/ }).click();
}

async function finishBattle(pages: Page[], abilities: RegExp[], nextHeading: RegExp) {
  for (let round = 1; round <= 10; round++) {
    await expect(pages[0]!.getByRole("heading", { name: `Round ${round}`, exact: true })).toBeVisible();
    // Revise the leader's plan before the other three can finish the round.
    await lockRound(pages[0]!, abilities[0]!);
    await Promise.all(pages.slice(1).map((page, index) => lockRound(page, abilities[index + 1]!)));
    await Promise.all(pages.map(page => expect(page.getByRole("heading", { name: nextHeading })
      .or(page.getByRole("heading", { name: `Round ${round + 1}`, exact: true }))).toBeVisible()));
    if (await pages[0]!.getByRole("heading", { name: nextHeading }).isVisible()) return;
  }
  await expect(pages[0]!.getByRole("heading", { name: nextHeading })).toBeVisible();
}

async function checkLayout(pages: Page[]) {
  for (const page of pages) {
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect.poll(() => page.evaluate(() => [...document.images].every(img => img.naturalWidth > 0))).toBe(true);
  }
}

async function join(page: Page, code: string) {
  await page.getByLabel("Party code", { exact: true }).fill(` ${code.toLowerCase()} `);
  await expect(page.getByLabel("Party code", { exact: true })).toHaveValue(code);
  await page.getByRole("button", { name: "Join", exact: true }).click();
}

test("validates before connecting and recovers from a missing party", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("Ankle Deep Games — Mystic Tavern");
  const name = page.getByPlaceholder("Dobby");
  const button = page.getByRole("button", { name: "Join", exact: true });
  await button.click();
  await expect(page.getByRole("alert")).toHaveText("Please enter your traveler name.");
  await name.fill("Guest");
  await button.click();
  await expect(page.getByRole("alert")).toHaveText("Please enter a party code.");
  await page.getByLabel("Party code").fill("A3");
  await button.click();
  await expect(page.getByRole("alert")).toContainText("four-character");
  await page.getByLabel("Party code").fill("AAAA");
  await page.getByLabel("Party code").fill("BB-BB");
  await button.click();
  await expect(page.getByRole("alert")).toContainText("four-character");
  await join(page, "XXXX");
  await expect(page.getByRole("alert")).toContainText("Party not found");
  await expect(button).toBeEnabled();
  await page.getByRole("button", { name: "Create a party" }).click();
  await expect(page.locator(".code")).toHaveText(/^[A-Z0-9]{4}$/);
  await page.getByRole("button", { name: "Leave" }).click();
  await expect(button).toBeEnabled();
  expect(await page.evaluate(() => localStorage.getItem("adg-reconnection-token"))).toBeNull();
});

test("can create and leave when browser storage is unavailable", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { get() { throw new DOMException("Storage unavailable"); } });
  });
  await page.goto("/");
  await page.getByLabel("Traveler name").fill("Guest");
  await page.getByRole("button", { name: "Create a party" }).click();
  await expect(page.getByRole("alert")).toContainText("storage is unavailable");
  await page.getByRole("button", { name: "Leave" }).click();
  await expect(page.getByPlaceholder("Dobby")).toBeVisible();
});

test("restores a rotated reconnect token on reload and isolates simultaneous parties", async ({ browser }) => {
  const { page: leader } = await newTraveler(browser, "Leader");
  const { page: friend } = await newTraveler(browser, "Friend");
  const { page: other } = await newTraveler(browser, "Other");
  for (const page of [leader, other]) await page.getByRole("button", { name: "Create a party" }).click();
  const code = (await leader.locator(".code").innerText()).trim();
  await expect(other.locator(".code")).not.toHaveText(code);
  await join(friend, code);
  await friend.getByRole("button", { name: /Paladin/ }).click();
  await friend.getByRole("button", { name: "Ready up" }).click();
  await expect(leader.getByRole("button", { name: /Paladin/ })).toBeDisabled();
  await expect(other.getByRole("button", { name: /Paladin/ })).toBeEnabled();
  const token = () => friend.evaluate(() => localStorage.getItem("adg-reconnection-token"));
  for (let i = 0; i < 2; i++) {
    const previous = await token();
    await friend.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect.poll(token).not.toBe(previous);
    await expect(friend.getByRole("button", { name: "Not ready" })).toBeVisible();
  }
  await friend.route("**/matchmake/reconnect/**", route => route.abort(), { times: 1 });
  await friend.reload();
  await expect(friend.getByRole("alert")).toContainText("Reload to retry");
  await friend.reload();
  await expect(friend.getByRole("button", { name: "Not ready" })).toBeVisible();
  await expect(friend.locator(".code")).toHaveText(code);
  await leader.getByRole("button", { name: "Leave" }).click();
  await expect(friend.getByText("Friend ★")).toBeVisible();
  await expect(other.locator(".seat-count")).toHaveText("1 / 4 seats");
  await Promise.all([leader, friend, other].map(p => p.context().close()));
});

test("a temporary 503 preserves the same party seat for a reload", async ({ browser }) => {
  const { page: leader } = await newTraveler(browser, "Leader");
  const { page: friend } = await newTraveler(browser, "Friend");
  await leader.getByRole("button", { name: "Create a party" }).click();
  const code = await leader.locator(".code").innerText();
  const joined = friend.waitForResponse("**/matchmake/joinById/*");
  await join(friend, code);
  const { sessionId } = await (await joined).json();
  expect(sessionId).toBeTruthy();
  await friend.getByRole("button", { name: /Archer/ }).click();
  await friend.getByRole("button", { name: "Ready up" }).click();
  await expect(friend.getByRole("button", { name: "Not ready" })).toBeVisible();
  const saved = () => friend.evaluate(() => localStorage.getItem("adg-reconnection-token"));
  const original = await saved();
  expect(original).toBeTruthy();

  await friend.route("**/matchmake/reconnect/**", route => route.fulfill({
    status: 503, contentType: "text/plain", body: "Service unavailable"
  }), { times: 1 });
  await friend.reload();
  await expect(friend.getByRole("alert")).toContainText("Reload to retry");
  expect((await saved()) === original).toBe(true);

  const resumed = friend.waitForResponse("**/matchmake/reconnect/*");
  await friend.reload();
  const reservation = await (await resumed).json();
  expect(reservation.sessionId).toBe(sessionId);
  await expect(friend.locator(".code")).toHaveText(code);
  await expect(friend.locator(".role-card.selected")).toContainText("Archer");
  await expect(friend.getByRole("button", { name: "Not ready" })).toBeVisible();
  await expect(leader.locator(".party-seats")).toContainText("Friend");
  await expect(leader.locator(".seat-count")).toHaveText("2 / 4 seats");
  const rotated = await saved();
  expect(rotated).toBeTruthy();
  expect(rotated === original).toBe(false);
  await Promise.all([leader, friend].map(p => p.context().close()));
});

test("gateway timeouts sharing Colyseus rejection codes still allow retry", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.setItem("adg-reconnection-token", "ABCD:temporary"));
  for (const status of [522, 524]) {
    await page.route("**/matchmake/reconnect/**", route => route.fulfill({
      status, contentType: "text/html", body: "Gateway timeout"
    }), { times: 1 });
    await page.reload();
    await expect(page.getByRole("alert")).toContainText("Reload to retry");
    expect(await page.evaluate(() => localStorage.getItem("adg-reconnection-token"))).toBe("ABCD:temporary");
  }
});

test("clears malformed tokens and tokens rejected by a live room", async ({ page, browser }) => {
  await page.goto("/");
  await page.getByLabel("Traveler name").fill("Host");
  await page.getByRole("button", { name: "Create a party" }).click();
  const code = await page.locator(".code").innerText();
  const guest = await browser.newPage();
  await guest.goto("/");
  for (const token of ["malformed", `${code}:invalid`]) {
    await guest.evaluate(value => localStorage.setItem("adg-reconnection-token", value), token);
    await guest.reload();
    await expect(guest.getByRole("alert")).toContainText(token === "malformed" ? "invalid" : "no longer available");
    expect(await guest.evaluate(() => localStorage.getItem("adg-reconnection-token"))).toBeNull();
  }
  await guest.close();
});

test("four players complete the shared tracer-bullet adventure", async ({ browser }) => {
  const travelers = await Promise.all([
    newTraveler(browser, "Jordan"),
    newTraveler(browser, "David"),
    newTraveler(browser, "Mara"),
    newTraveler(browser, "Theo")
  ]);
  const pages = travelers.map(({ page }) => page);
  await pages[0]!.setViewportSize({ width: 375, height: 812 });
  await pages[1]!.setViewportSize({ width: 768, height: 1024 });
  await pages[2]!.clock.setFixedTime(new Date(Date.now() + 3_600_000));
  await pages[3]!.setViewportSize({ width: 320, height: 740 });
  await checkLayout(pages);

  await pages[0]!.getByRole("button", { name: "Create a party" }).click();
  const roomCode = (await pages[0]!.locator(".code").textContent())!.trim();
  expect(roomCode).toMatch(/^[A-Z0-9]{4}$/);
  await pages[0]!.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await pages[0]!.locator(".code").click();
  await expect(pages[0]!.getByText("Party code copied.")).toBeVisible();
  expect(await pages[0]!.evaluate(() => navigator.clipboard.readText())).toBe(roomCode);

  for (const page of pages.slice(1)) {
    await join(page, roomCode);
  }

  const roles = [/Paladin/, /Black Mage/, /White Mage/, /Archer/];
  for (let index = 0; index < pages.length; index += 1) {
    await pages[index]!.getByRole("button", { name: roles[index]! }).click();
    if (index === 0) await pages[index]!.getByRole("button", { name: "Portrait B" }).click();
    await pages[index]!.getByRole("button", { name: "Ready up" }).click();
  }

  const leader = pages[0]!;
  await expect(pages[1]!.getByAltText("Paladin character")).toHaveAttribute("src", /PALADIN-MALE/);
  await checkLayout(pages);
  await leader.getByRole("button", { name: "Begin the adventure" }).click();
  for (const line of [/Rain needles/, /You carry the crystal/, /Heroes\? In our alley/, /The strangers exchange/]) {
    for (const page of pages) await expect(page.getByText(line)).toBeVisible();
    await leader.getByRole("button", { name: /Continue|Stand together/ }).click();
  }
  await expect(leader.getByText("Round 1", { exact: true })).toBeVisible();
  await checkLayout(pages);
  // The third browser's wall clock is an hour fast.
  await expect(pages[2]!.locator(".round-timer b")).toHaveText(/^(20|1[0-9])$/);
  await lockRound(leader, /Stand Fast/);
  await expect(leader.getByText("Action locked")).toBeVisible();
  await leader.reload();
  await expect(leader.getByText("Action locked")).toBeVisible();

  const abilities = [/Radiant Strike/, /Arcane Bolt/, /Light Burst/, /Quick Shot/];
  await finishBattle(pages, abilities, /How will you meet the night/);

  await checkLayout(pages);
  for (const page of pages) await page.getByRole("button", { name: /Rotate the watch/ }).click();
  await expect(pages[0]!.getByRole("heading", { name: "The watch rotates." })).toBeVisible();
  await leader.reload();
  for (const page of pages) await expect(page.getByText(/sentry spots the brood/)).toBeVisible();
  await leader.getByRole("button", { name: "Face the Sovereign" }).click();
  await expect(leader.locator(".enemies .unit-card")).toHaveCount(1);

  await finishBattle(pages, abilities, /Dawn reaches the alley/);
  for (const page of pages) await expect(page.getByText("Sovereign defeated", { exact: true })).toBeVisible();
  await checkLayout(pages);
  await leader.reload();
  await expect(leader.getByText(/Four crystals answer/)).toBeVisible();

  await leader.getByRole("button", { name: "Gather the party again" }).click();
  for (const page of pages) await page.getByRole("button", { name: "Ready up" }).click();
  await leader.getByRole("button", { name: "Begin the adventure" }).click();
  for (const line of [/Rain needles/, /You carry the crystal/, /Heroes\? In our alley/]) {
    await expect(leader.getByText(line)).toBeVisible();
    await leader.getByRole("button", { name: "Continue" }).click();
  }
  await leader.getByRole("button", { name: "Stand together" }).click();
  await finishBattle(pages, abilities, /How will you meet the night/);
  await leader.getByRole("button", { name: /All rest/ }).click();
  await expect(leader.getByText("1 / 4 votes cast")).toBeVisible();
  await leader.reload();
  await expect(leader.getByText("1 / 4 votes cast")).toBeVisible();
  await pages[1]!.getByRole("button", { name: /All rest/ }).click();
  for (const page of pages.slice(2)) await page.getByRole("button", { name: /Rotate the watch/ }).click();
  for (const page of pages) await expect(page.getByText("The party sleeps.")).toBeVisible();
  await leader.getByRole("button", { name: "Face the Sovereign" }).click();
  for (const page of pages) await expect(page.getByText("Brood Minion", { exact: true })).toBeVisible();
  await finishBattle(pages, abilities, /Dawn reaches the alley/);
  for (const page of pages) {
    await expect(page.getByText("All rest", { exact: true })).toBeVisible();
    await expect(page.getByText("Sovereign defeated", { exact: true })).toBeVisible();
  }

  await Promise.all(travelers.map(({ context }) => context.close()));
});
