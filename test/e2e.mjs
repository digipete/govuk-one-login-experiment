// End-to-end smoke test against the simulator (non-interactive mode).
// Prereqs: `npm run simulator` and `npm run start:sim` running.
//   EXPECT_ERROR=1 asserts the app REJECTS the response (use with simulator error injection).
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const BASE = process.env.BASE_URL ?? "http://localhost:8080";
const expectError = process.env.EXPECT_ERROR === "1";
const shots = process.env.SCREENSHOT_DIR;

// CHROMIUM_PATH: use an already-installed browser instead of `npx playwright install`.
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const creds = process.env.PROTOTYPE_USERNAME
  ? { httpCredentials: { username: process.env.PROTOTYPE_USERNAME, password: process.env.PROTOTYPE_PASSWORD } }
  : {};
const page = await browser.newPage(creds);
const step = async (name, fn) => {
  await fn();
  console.log(`  ok - ${name}`);
  if (shots) await page.screenshot({ path: `${shots}/${name.replace(/\W+/g, "-")}.png`, fullPage: true });
};

try {
  await page.goto(`${BASE}/developer`);
  await page.click("#sign-in");

  if (process.env.EXPECT_ERROR === "verify") {
    // Sign-in should succeed, identity step should be rejected (core identity error injection)
    await page.waitForSelector("#user-id", { timeout: 10000 });
    await page.click("#verify");
    await step("app rejected the core identity JWT", async () => {
      const msg = await page.textContent("#error", { timeout: 10000 });
      console.log(`     rejection message: ${msg.trim()}`);
    });
  } else if (expectError) {
    await step("app rejected the response", async () => {
      const msg = await page.textContent("#error", { timeout: 10000 });
      console.log(`     rejection message: ${msg.trim()}`);
    });
  } else {
    await step("authenticated (Cl.Cm) and linked to internal user id", async () => {
      await page.waitForSelector("#user-id", { timeout: 10000 });
    });
    await step("identity proven (Cl.Cm.P2) and core identity JWT verified via DID", async () => {
      await page.click("#verify");
      const identity = await page.textContent("#identity", { timeout: 10000 });
      if (!identity.includes("GivenName")) throw new Error("No name in verified identity");
    });
    await step("signed out of service and One Login", async () => {
      await page.click("#sign-out");
      await page.waitForSelector("#signed-out", { timeout: 10000 });
    });
  }
  console.log("PASS");
} catch (err) {
  console.error("FAIL:", err.message);
  console.error(await page.content().catch(() => ""));
  process.exitCode = 1;
} finally {
  await browser.close();
}
