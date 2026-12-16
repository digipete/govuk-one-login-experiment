// Pay a fee: GOV.UK One Login sign-in joined to a GOV.UK Pay payment.
// Prereqs: `npm run simulator`, `npm run pay-stub` and `npm run start:sim` running.
// Covers: identity pages left unchanged, the form and its validation, prefilling from One Login, check answers, paying with a test
// card, a declined card, cancelling on the payment page, a timed-out payment, staff and API views,
// the return link from another browser, and signed webhooks.
import { createRequire } from "node:module";
import { createHmac, randomUUID } from "node:crypto";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const BASE = (process.env.BASE_URL ?? "http://localhost:8080").replace(/\/$/, "");
const SIMULATOR = process.env.SIMULATOR_URL ?? "http://localhost:3000";
const PAY = (process.env.PAY_STUB_URL ?? "http://localhost:3001").replace(/\/$/, "");
const WEBHOOK_SECRET = process.env.PAY_WEBHOOK_SECRET ?? "local-webhook-secret-change-me";
const shots = process.env.SCREENSHOT_DIR;
const REF = `P-${randomUUID().slice(0, 8)}`.toUpperCase();
const SIM_EMAIL = "test@example.com";

const simConfig = async (body) => {
  const res = await fetch(`${SIMULATOR}/config`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`simulator /config returned ${res.status}`);
};
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
const creds = process.env.PROTOTYPE_USERNAME
  ? { httpCredentials: { username: process.env.PROTOTYPE_USERNAME, password: process.env.PROTOTYPE_PASSWORD } }
  : {};
let page;
const step = async (name, fn) => {
  await fn();
  console.log(`  ok - ${name}`);
  if (shots) await page.screenshot({ path: `${shots}/pay-${name.replace(/\W+/g, "-")}.png`, fullPage: true });
};
const text = async (sel) => (await page.textContent(sel, { timeout: 10000 })).trim();
const expect = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

// Pay on the stand-in's card page with a test card.
async function payWith(card) {
  await page.waitForSelector("#card-no", { timeout: 10000 });
  await page.fill("#card-no", card);
  await page.click("#submit-card-details");
  if (card === "4444333322221111") await page.click("#confirm");
}
async function startPayment(fee, application) {
  await page.goto(`${BASE}/pay`);
  await page.check(`#fee-${fee}`);
  if (application) await page.check(`#application-${application}`);
  await page.click("#continue");
  await page.waitForSelector("#check-answers");
  await page.click("#continue-to-payment");
}

try {
  // Staff: a reference with one person invited.
  const ops = await (await browser.newContext(creds)).newPage();
  await ops.goto(`${BASE}/operational/references/new`);
  await ops.fill("#reference", REF);
  await ops.click("#create-reference");
  await ops.waitForSelector("#reference-title");
  await ops.goto(`${BASE}/operational/references/${REF}/invite`);
  await ops.fill("#name", "Kim Payer");
  await ops.fill("#email", SIM_EMAIL);
  await ops.selectOption("#role", "applicant");
  await ops.click("#send-invite");
  const invite = (await ops.textContent("#invite-url")).trim();

  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}`, returnCodes: [] } });
  const ctx = await browser.newContext(creds);
  page = await ctx.newPage();

  await step("signed in, identity not yet proven: application fee is locked, name must be typed", async () => {
    await page.goto(`${BASE}/start`);
    await page.waitForSelector("#prove-identity", { timeout: 10000 });
    await page.goto(`${BASE}/payments`);
    await page.waitForSelector("#no-payments");
    await page.click("#pay-a-fee");
    expect(await page.isDisabled("#fee-application"), "Application fee should need a confirmed identity");
    expect((await page.inputValue("#email")) === SIM_EMAIL, "Email not prefilled from One Login");
    expect(!(await page.getAttribute("#name", "readonly")), "Name should be editable without a confirmed identity");
  });
  await step("validation: nothing chosen, bad email", async () => {
    await page.fill("#email", "not-an-email");
    await page.click("#continue");
    const errors = await text(".error-summary");
    expect(errors.includes("Select what you are paying for") && errors.includes("full name") && errors.includes("correct format"), `Errors: ${errors}`);
  });
  await step("a tampered fee is refused on the server", async () => {
    const res = await page.request.post(`${BASE}/pay`, { form: { fee: "application", name: "X", email: SIM_EMAIL } });
    expect(res.status() === 400 && (await res.text()).includes("Prove your identity before"), "Locked fee accepted");
  });
  await step("sign out", async () => {
    await page.goto(`${BASE}/account`);
    await page.click("#sign-out");
    await page.waitForSelector("#signed-out", { timeout: 10000 });
  });

  await step("invitation, sign in and prove identity", async () => {
    await page.goto(invite);
    await page.click("#accept-invite");
    await page.click("#continue-to-one-login");
    await page.waitForSelector("#confirm-details", { timeout: 10000 });
    await page.click("#confirm-details");
    await page.waitForSelector("#confirmation");
  });
  let verifiedName;
  await step("identity pages are unchanged: no payment content, no Pay origin in their security policy", async () => {
    for (const path of ["/", "/account", "/check-details", "/confirmation", "/settings"]) {
      const res = await page.request.get(`${BASE}${path}`);
      const html = await res.text();
      expect(!/pay a fee|payment/i.test(html), `${path} mentions payments`);
      expect(!res.headers()["content-security-policy"].includes(PAY), `${path} CSP allows Pay`);
    }
  });
  await step("form is prefilled from One Login: confirmed name (read only), email, application", async () => {
    await page.goto(`${BASE}/payments`);
    await page.click("#pay-a-fee");
    verifiedName = await page.inputValue("#name");
    expect(verifiedName && (await page.getAttribute("#name", "readonly")) !== null, "Confirmed name not used");
    expect(!(await page.isDisabled("#fee-application")), "Application fee still locked after identity confirmed");
    await page.click("#continue");
    const errors = await text(".error-summary");
    expect(errors.includes("Select which application"), `Errors: ${errors}`);
  });
  await step("check answers, then GOV.UK Pay gets the amount from the server, the name and email", async () => {
    await page.check("#fee-application");
    await page.check(`#application-${REF}`);
    await page.click("#continue");
    expect((await text("#check-amount")) === "£20", "Amount on check answers");
    expect((await text("#check-application")) === REF, "Application on check answers");
    const csp = (await page.request.get(`${BASE}/pay/check`)).headers()["content-security-policy"];
    expect(csp.includes(`form-action 'self'`) && csp.includes(PAY), `Check answers CSP should allow Pay: ${csp}`);
    await page.click("#continue-to-payment");
    await page.waitForSelector("#card-no", { timeout: 10000 });
    expect(page.url().startsWith(PAY), `Not on the payment page: ${page.url()}`);
    expect((await text("#stub-amount")) === "£20.00", "Pay was asked for the wrong amount");
    expect((await page.inputValue("#cardholder-name")) === verifiedName, "Cardholder name not prefilled");
    expect((await page.inputValue("#email")) === SIM_EMAIL, "Email not passed to Pay");
  });
  let doneUrl;
  await step("pay with a test card: payment received", async () => {
    await payWith("4444333322221111");
    await page.waitForSelector("#payment-confirmation", { timeout: 10000 });
    expect((await text("#payment-reference")).startsWith(REF), "Reference should start with the application");
    doneUrl = page.url();
  });
  await step("declined card", async () => {
    await startPayment("official-copy", REF);
    await payWith("4000000000000002");
    await page.waitForSelector("#payment-declined", { timeout: 10000 });
    await page.waitForSelector("#try-again");
  });
  await step("cancelled on the payment page", async () => {
    await startPayment("search", "none");
    await page.waitForSelector("#cancel-payment");
    await page.click("#cancel-payment");
    await page.waitForSelector("#payment-cancelled", { timeout: 10000 });
  });
  await step("left on the payment page: your payments shows it in progress, and the person can cancel it", async () => {
    await startPayment("official-copy", "none");
    await page.waitForSelector("#card-no");
    await page.goto(`${BASE}/payments`);
    const t = await text("#payments");
    expect(t.includes("Paid") && t.includes("Card declined") && t.includes("Cancelled") && t.includes("In progress"), `Payments: ${t}`);
    await page.click("#payments form button");
    await page.waitForSelector("#payment-cancelled", { timeout: 10000 });
  });
  await step("timed out at GOV.UK Pay (P0020): found from your payments", async () => {
    await startPayment("search", "none");
    await page.waitForSelector("#card-no");
    const token = new URL(page.url()).pathname.split("/").pop();
    expect((await fetch(`${PAY}/_stub/secure/${token}/expire`, { method: "POST" })).status === 204, "Stand-in did not expire it");
    await page.goto(`${BASE}/payments`);
    await page.click("#payments tbody tr:first-child a");
    await page.waitForSelector("#payment-expired", { timeout: 10000 });
  });
  await step("staff see the payments against the application", async () => {
    await ops.goto(`${BASE}/operational/payments`);
    await ops.fill("#reference", REF.toLowerCase());
    await ops.click("#find-payments");
    const t = await ops.textContent("#payments");
    expect(t.includes("Application fee") && t.includes("£20") && t.includes("Paid") && t.includes("Kim Payer"), `Staff table: ${t}`);
    expect(t.includes("Card declined"), "Declined payment missing for staff");
    expect(!t.includes("Official search"), "Payment not for this application shown");
    await ops.goto(`${BASE}/operational/references/${REF}`);
    expect(!(await ops.$("#payments")) && !/payment/i.test(await ops.textContent("main")), "Identity checks page changed");
  });
  await step("back-office API: payments on their own endpoint; the application endpoint is unchanged", async () => {
    const body = await (await fetch(`${BASE}/internal/v1/payments?application=${REF}`)).json();
    const paid = body.payments?.find((p) => p.status === "success");
    expect(paid?.amount === 2000 && paid.feeId === "application", `API: ${JSON.stringify(body.payments)}`);
    const app = await (await fetch(`${BASE}/internal/v1/applications/${REF}`)).json();
    expect(app.application && !("payments" in app.application), "Application API response changed");
  });
  await step("the return link in another browser shows the outcome but nothing personal", async () => {
    const other = await (await browser.newContext(creds)).newPage();
    await other.goto(doneUrl);
    await other.waitForSelector("#payment-confirmation");
    const html = await other.content();
    expect(!html.includes(verifiedName) && !html.includes(SIM_EMAIL), "Personal details on a shared link");
    await other.goto(`${BASE}/pay/return/xxxxxxxxxxxxxxxxxxxxxxxx`);
    await other.waitForSelector("#payment-not-found");
    await other.context().close();
  });
  await step("webhooks: unsigned or wrongly signed are refused; a signed one for an unknown payment is accepted", async () => {
    const body = JSON.stringify({ event_type: "card_payment_succeeded", resource_id: "nope", resource_type: "payment" });
    const send = (sig) =>
      fetch(`${BASE}/webhooks/govuk-pay`, { method: "POST", headers: { "content-type": "application/json", ...(sig ? { "pay-signature": sig } : {}) }, body });
    expect((await send()).status === 401, "Unsigned webhook accepted");
    expect((await send("0".repeat(64))).status === 401, "Badly signed webhook accepted");
    expect((await send(createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex"))).status === 200, "Signed webhook refused");
  });
  console.log("PASS");
} catch (err) {
  console.error("FAIL:", err.message);
  if (page) console.error(page.url());
  process.exitCode = 1;
} finally {
  await browser.close();
}
