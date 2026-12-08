// User-facing journey test against the simulator: what a member of the public sees.
// Prereqs: `npm run simulator` and `npm run start:sim` running.
// Uses the simulator's /config to play a brand-new user and an identity check that fails.
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const BASE = (process.env.BASE_URL ?? "http://localhost:8080").replace(/\/$/, "");
const SIMULATOR = process.env.SIMULATOR_URL ?? "http://localhost:3000";
const shots = process.env.SCREENSHOT_DIR;

const simConfig = async (body) => {
  const res = await fetch(`${SIMULATOR}/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`simulator /config returned ${res.status}`);
};
const original = await (await fetch(`${SIMULATOR}/config`)).json();

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const creds = process.env.PROTOTYPE_USERNAME
  ? { httpCredentials: { username: process.env.PROTOTYPE_USERNAME, password: process.env.PROTOTYPE_PASSWORD } }
  : {};
let page;
const step = async (name, fn) => {
  await fn();
  console.log(`  ok - ${name}`);
  if (shots) await page.screenshot({ path: `${shots}/${name.replace(/\W+/g, "-")}.png`, fullPage: true });
};
const h1 = () => page.textContent("h1");
const expectH1 = async (text) => {
  const got = (await h1()).trim();
  if (!got.includes(text)) throw new Error(`Expected heading "${text}", got "${got}"`);
};

try {
  // A new person: fresh sub, so nothing is remembered from earlier runs.
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}`, returnCodes: [] } });
  let ctx = await browser.newContext(creds);
  page = await ctx.newPage();

  await step("start page", async () => {
    await page.goto(BASE);
    await page.waitForSelector("#start");
  });
  await step("signed in with One Login and asked to prove identity", async () => {
    await page.click("#start");
    await page.waitForSelector("#prove-identity", { timeout: 10000 });
  });
  await step("explains how to prove your identity", async () => {
    await page.click("#prove-identity");
    await expectH1("Prove your identity");
  });
  await step("identity proven, details shown for checking", async () => {
    await page.click("#continue-to-one-login");
    await page.waitForSelector("#full-name", { timeout: 10000 });
    const name = (await page.textContent("#full-name")).trim();
    if (!name || name === "Not provided") throw new Error("No name on check details page");
    console.log(`     name shown: ${name}, born ${(await page.textContent("#birth-date")).trim()}`);
  });
  await step("confirmation", async () => {
    await page.click("#confirm-details");
    await page.waitForSelector("#confirmation");
  });
  await step("account remembers the proven identity", async () => {
    await page.goto(`${BASE}/account`);
    await expectH1("Welcome");
  });
  await step("signed out of service and One Login", async () => {
    await page.click("#sign-out");
    await page.waitForSelector("#signed-out", { timeout: 10000 });
  });
  await step("returning user is recognised after signing in again", async () => {
    await page.goto(BASE);
    await page.click("#start");
    await page.waitForURL(/\/account$/, { timeout: 10000 });
    await expectH1("Welcome");
    await page.click("#sign-out");
    await page.waitForSelector("#signed-out", { timeout: 10000 });
  });

  // Identity check fails: One Login returns a returnCode instead of an identity.
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}`, returnCodes: [{ code: "C" }] } });
  await step("identity not confirmed (return code)", async () => {
    await page.goto(`${BASE}/start`);
    await page.waitForSelector("#prove-identity", { timeout: 10000 });
    await page.goto(`${BASE}/prove-your-identity/start`);
    await page.waitForSelector("#return-codes", { state: "attached", timeout: 10000 });
    await expectH1("We could not confirm your identity");
  });
  await simConfig({ responseConfiguration: { returnCodes: [] } });

  // The user stops part way through: One Login sends ?error=access_denied back to the service.
  await step("cancelled at One Login (access_denied)", async () => {
    // Start the journey but don't follow it to One Login; come back as One Login would on cancel.
    const res = await page.request.get(`${BASE}/prove-your-identity/start`, { maxRedirects: 0 });
    const state = new URL(res.headers().location).searchParams.get("state");
    await page.goto(`${BASE}/oidc/authorization-code/callback?error=access_denied&state=${state}`);
    await page.waitForSelector("#try-again", { timeout: 10000 });
    await expectH1("You did not finish");
  });
  await ctx.close();

  // Journey settings: one request for sign in + identity, with PKCE, then sign-in only.
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}` } });
  ctx = await browser.newContext(creds);
  page = await ctx.newPage();
  await step("journey settings: identity in the same request, PKCE on", async () => {
    await page.goto(`${BASE}/settings`);
    await page.check("#identity-1"); // single request
    await page.check("#pkce");
    await page.click("#save-settings");
    await page.waitForSelector("#saved");
    const preview = await page.textContent("#preview");
    if (!preview.includes("Cl.Cm.P2") || !preview.includes("S256")) throw new Error(`Unexpected preview: ${preview}`);
  });
  await step("start goes straight through sign in and identity to check details", async () => {
    await page.goto(BASE);
    await page.click("#start");
    await page.waitForSelector("#full-name", { timeout: 10000 });
    const panel = await page.textContent("#tester-panel");
    if (!panel.includes("code_challenge_method")) throw new Error("PKCE not shown as sent");
    await page.click("#sign-out");
    await page.waitForSelector("#signed-out", { timeout: 10000 });
  });
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}` } });
  await step("journey settings: sign in only, no identity", async () => {
    await page.goto(`${BASE}/settings`);
    await page.check("#identity-2"); // off
    await page.uncheck("#pkce");
    await page.click("#save-settings");
    await page.goto(`${BASE}/start`);
    await page.waitForURL(/\/account$/, { timeout: 10000 });
    if (await page.$("#prove-identity")) throw new Error("Asked to prove identity with identity switched off");
    await page.click("#sign-out");
    await page.waitForSelector("#signed-out", { timeout: 10000 });
  });
  await step("journey settings: wrong ID token algorithm is refused, with a hint", async () => {
    await page.goto(`${BASE}/settings`);
    await page.check("#idTokenAlg-1"); // RS256; the simulator signs with ES256
    await page.click("#save-settings");
    await page.goto(`${BASE}/start`);
    await expectH1("Sorry, there is a problem");
    const text = await page.textContent("main");
    if (!text.includes("ID token signing algorithm")) throw new Error("No algorithm hint for testers");
  });
  await step("journey settings: reset to defaults", async () => {
    await page.goto(`${BASE}/settings`);
    await page.click("#reset-settings");
    if (!(await page.isChecked("#identity-0"))) throw new Error("Reset did not restore defaults");
  });
  await ctx.close();

  // A different browser with no session.
  ctx = await browser.newContext(creds);
  page = await ctx.newPage();
  await step("session expired (callback with no sign-in in progress)", async () => {
    await page.goto(`${BASE}/oidc/authorization-code/callback?code=stale&state=stale`);
    await page.waitForSelector("#sign-in-again");
  });
  await step("protected page without a session", async () => {
    await page.goto(`${BASE}/check-details`);
    await expectH1("Your session has timed out");
  });

  // In-person (Post Office) return: One Login's email link lands on /return (the LandingPageUrl).
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}` } });
  await step("in-person return: signed in and offered the result", async () => {
    await page.goto(`${BASE}/return`);
    await page.waitForSelector("#get-result", { timeout: 10000 });
  });
  await step("in-person return: result collected", async () => {
    await page.click("#get-result");
    await page.waitForSelector("#full-name", { timeout: 10000 });
  });
  await ctx.close();
  console.log("PASS");
} catch (err) {
  console.error("FAIL:", err.message);
  console.error(await page?.content().catch(() => ""));
  process.exitCode = 1;
} finally {
  await simConfig({ responseConfiguration: { sub: original.responseConfiguration?.sub, returnCodes: [] } }).catch(() => {});
  await browser.close();
}
