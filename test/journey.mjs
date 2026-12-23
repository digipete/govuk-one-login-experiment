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
// References for this run, created on the operational screens.
const REF = `T-${randomUUID().slice(0, 8)}`.toUpperCase();
const SIM_EMAIL = "test@example.com"; // the email address the simulator signs everyone in with
const internalRaw = (path, { method = "GET", body } = {}) =>
  fetch(`${BASE}/internal/v1${path}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(creds.httpCredentials
        ? { authorization: `Basic ${Buffer.from(`${creds.httpCredentials.username}:${creds.httpCredentials.password}`).toString("base64")}` }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const internal = async (path, options) => {
  const res = await internalRaw(path, options);
  if (!res.ok) throw new Error(`internal ${path} returned ${res.status}`);
  return res.json();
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
const expectOn = (p, selector) => p.waitForSelector(selector, { timeout: 10000 });
const expectH1 = async (text) => {
  const got = (await h1()).trim();
  if (!got.includes(text)) throw new Error(`Expected heading "${text}", got "${got}"`);
};

try {
  // Operational user: their own browser.
  const opsCtx = await browser.newContext(creds);
  const ops = await opsCtx.newPage();
  const createReference = async (reference = "", description = "") => {
    await ops.goto(`${BASE}/operational/references/new`);
    await ops.fill("#reference", reference);
    await ops.fill("#description", description);
    await ops.click("#create-reference");
    await ops.waitForSelector("#reference-title");
    return (await ops.textContent("#reference-title")).trim();
  };
  const inviteTo = async (ref, name, email, role = "executor") => {
    await ops.goto(`${BASE}/operational/references/${ref}/invite`);
    await ops.fill("#name", name);
    await ops.fill("#email", email);
    await ops.selectOption("#role", role);
    await ops.click("#send-invite");
    await ops.waitForSelector("#invite-url");
    return (await ops.textContent("#invite-url")).trim();
  };
  const acceptInvite = async (url) => {
    await page.goto(url);
    await page.click("#accept-invite");
  };
  const checksTable = async (ref) => {
    await ops.goto(`${BASE}/operational/references/${ref}`);
    return ops.textContent("#checks");
  };

  let linkA, linkB;
  page = ops;
  await step("operational: add a new reference", async () => {
    await ops.goto(`${BASE}/operational`);
    await ops.click("#add-reference");
    await ops.fill("#reference", "no!");
    await ops.click("#create-reference");
    await ops.waitForSelector(".error-summary");
    if ((await createReference(REF, "26 Example Road")) !== REF) throw new Error("Reference not created");
    await ops.waitForSelector("#no-checks");
    const generated = await createReference();
    if (!/^ASN-\d{4}-[A-Z]{2}$/.test(generated)) throw new Error(`Unexpected generated reference ${generated}`);
  });
  await step("operational: an existing reference can't be created twice", async () => {
    await ops.goto(`${BASE}/operational/references/new`);
    await ops.fill("#reference", REF);
    await ops.click("#create-reference");
    await ops.waitForSelector("#open-existing");
  });
  await step("operational: invite two people, with an email preview and a personal link each", async () => {
    await ops.goto(`${BASE}/operational/references/${REF}/invite`);
    await ops.click("#send-invite");
    const errors = await ops.textContent(".error-summary");
    if (!errors.includes("full name") || !errors.includes("email") || !errors.includes("role")) throw new Error(`Validation: ${errors}`);
    linkA = await inviteTo(REF, "Kim Example", SIM_EMAIL, "executor");
    if (!(await ops.textContent("#email-preview")).includes(REF)) throw new Error("Email preview without the reference");
    linkB = await inviteTo(REF, "Sam Example", "sam@example.com", "beneficiary");
    if (linkA === linkB) throw new Error("Links are not personal");
    await ops.goto(`${BASE}/operational/references/${REF}/invite`);
    await ops.fill("#name", "Kim Again");
    await ops.fill("#email", SIM_EMAIL.toUpperCase());
    await ops.selectOption("#role", "attorney");
    await ops.click("#send-invite");
    if (!(await ops.textContent(".error-summary")).includes("already been invited")) throw new Error("Duplicate email allowed");
  });
  await step("operational: find the reference and see both requests", async () => {
    await ops.goto(`${BASE}/operational`);
    await ops.fill("#reference", REF.toLowerCase());
    await ops.click("#find");
    await ops.waitForSelector("#checks");
    const t = await ops.textContent("#checks");
    if (!t.includes("Kim Example") || !t.includes("Sam Example") || !t.includes("Invitation sent")) throw new Error(`Table: ${t}`);
    await ops.goto(`${BASE}/operational/find?reference=NOPE-0000`);
    await ops.waitForSelector(".error-summary");
  });

  // Person A: a new person, following their invitation link.
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}`, returnCodes: [] } });
  let ctx = await browser.newContext(creds);
  page = await ctx.newPage();

  await step("start page", async () => {
    await page.goto(BASE);
    await page.waitForSelector("#start");
  });
  await step("invitation link: shows the reference, no need to type it", async () => {
    await page.goto(linkA);
    // Must be a link, not a form: browsers block form submissions that redirect on to One Login's other addresses.
    if ((await page.$eval("#accept-invite", (el) => el.tagName)) !== "A") throw new Error("Continue must be a link, not a form");
    if ((await page.textContent("#invite-reference")).trim() !== REF) throw new Error("Reference not on invitation page");
    if (!(await checksTable(REF)).includes("Invitation opened")) throw new Error("Opened not recorded");
  });
  await step("signed in with One Login, then asked to prove identity for that application", async () => {
    await page.click("#accept-invite");
    await expectH1("Prove your identity");
    if ((await page.textContent("#reference-shown")).trim() !== REF) throw new Error("Reference not carried through");
  });
  await step("identity proven, details shown for checking", async () => {
    await page.click("#continue-to-one-login");
    await page.waitForSelector("#full-name", { timeout: 10000 });
    const name = (await page.textContent("#full-name")).trim();
    if (!name || name === "Not provided") throw new Error("No name on check details page");
    console.log(`     name shown: ${name}, born ${(await page.textContent("#birth-date")).trim()}`);
  });
  await step("confirmation, counting everyone invited", async () => {
    if ((await page.textContent("#application-ref")).trim() !== REF) throw new Error("Reference missing on check details");
    await page.click("#confirm-details");
    await page.waitForSelector("#confirmation");
    const progress = await page.textContent("#application-progress");
    if (!progress.includes("1 of 2")) throw new Error(`Unexpected progress: ${progress}`);
  });
  await step("operational: sees one confirmed, one still invited", async () => {
    const t = await checksTable(REF);
    if (!t.includes("Identity confirmed") || !t.includes("Invitation sent")) throw new Error(`Table: ${t}`);
    if ((await ops.textContent("#confirmed-count")).trim() !== "1 of 2") throw new Error("Count wrong");
    if (await ops.$(`.email-mismatch`)) throw new Error("Same email flagged");
  });
  await step("account remembers the proven identity", async () => {
    await page.goto(`${BASE}/account`);
    await expectH1("Welcome");
    if (!(await page.textContent("#applications")).includes(REF)) throw new Error("Application not listed");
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
    const res = await page.request.get(`${BASE}/prove-your-identity/start`, { maxRedirects: 0 });
    const state = new URL(res.headers().location).searchParams.get("state");
    await page.goto(`${BASE}/oidc/authorization-code/callback?error=access_denied&state=${state}`);
    await page.waitForSelector("#try-again", { timeout: 10000 });
    await expectH1("You did not finish");
  });
  await ctx.close();

  // Someone else tries to use person A's link: it's tied to A's One Login account.
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}` } });
  ctx = await browser.newContext(creds);
  page = await ctx.newPage();
  await step("an invitation link can't be used by a second account", async () => {
    await acceptInvite(linkA);
    await page.waitForSelector("#invite-used", { timeout: 10000 });
  });
  await step("an invalid invitation link is refused", async () => {
    await page.goto(`${BASE}/invite/${"x".repeat(43)}`);
    await page.waitForSelector("#invite-invalid");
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
    await page.check('input[name="claims"][value="passport"]'); // document details, for caseworkers
    await page.click("#save-settings");
    await page.waitForSelector("#saved");
    const preview = await page.textContent("#preview");
    if (!preview.includes("Cl.Cm.P2") || !preview.includes("S256")) throw new Error(`Unexpected preview: ${preview}`);
  });
  await step("invitation in same-request mode still signs in first, then proves identity", async () => {
    await simConfig({ responseConfiguration: { passportDetails: [{ documentNumber: "321654987", icaoIssuerCode: "GBR", expiryDate: "2030-01-01" }] } });
    const ref = await createReference(`${REF}-S`);
    // Invited under the name the simulator confirms, at the email it signs in with: the straightforward route.
    const link = await inviteTo(ref, "Geoffrey Hearnshaw", SIM_EMAIL);
    await acceptInvite(link);
    await page.click("#continue-to-one-login"); // signed in only; the account matched, so straight on
    await page.waitForSelector("#full-name", { timeout: 10000 });
    if ((await page.textContent("#application-ref")).trim() !== ref) throw new Error("Reference lost in same-request mode");
    const panel = await page.textContent("#tester-panel");
    if (!panel.includes("code_challenge_method")) throw new Error("PKCE not shown as sent");
    await page.click("#confirm-details");
    await page.waitForSelector("#confirmation");
    // Caseworker: passport number masked until full details are asked for.
    await ops.goto(`${BASE}/operational/references/${ref}`);
    await ops.click(".person-link");
    const masked = (await ops.textContent("#document-number")).trim();
    if (!/•+\w{4}$/.test(masked)) throw new Error(`Passport number not masked: ${masked}`);
    await ops.click("#view-full");
    const shown = (await ops.textContent("#document-number")).trim();
    if (shown.includes("•")) throw new Error("Full details still masked");
    console.log(`     passport: ${masked} (masked), full on request`);
    await ops.waitForSelector("#no-review-flags"); // nothing unusual about this route
    await simConfig({ responseConfiguration: { passportDetails: null } });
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

  // Person B: invited at a different email address from the one they sign in with.
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}` } });
  ctx = await browser.newContext(creds);
  page = await ctx.newPage();
  await step("second person signed in with a different account: shown it, link not yet claimed", async () => {
    await acceptInvite(linkB);
    await page.waitForSelector("#invited-email", { timeout: 10000 });
    if ((await page.textContent("#invited-email")).trim() !== "sam@example.com") throw new Error("Invited email not shown");
    if ((await page.textContent("#signed-in-email")).trim() !== SIM_EMAIL) throw new Error("Signed-in email not shown");
    const { application } = await internal(`/applications/${REF}`);
    if (application.invitations.find((i) => i.name === "Sam Example").userId) throw new Error("Link claimed before the person chose");
  });
  await step("switches account: signed out of One Login, back in with the invited email", async () => {
    await simConfig({ responseConfiguration: { email: "sam@example.com" } });
    await page.click("#switch-account");
    await page.waitForSelector("#continue-to-one-login", { timeout: 15000 });
  });
  await step("second person proves their identity from their own link", async () => {
    await page.click("#continue-to-one-login");
    await page.click("#confirm-details");
    const progress = await page.textContent("#application-progress");
    if (!progress.includes("2 of 2")) throw new Error(`Expected 2 of 2: ${progress}`);
  });
  await step("operational: both confirmed; the account switch and another account's attempt are flagged", async () => {
    const t = await checksTable(REF);
    if ((await ops.textContent("#confirmed-count")).trim() !== "2 of 2") throw new Error(`Count: ${t}`);
    if (await ops.$(".email-mismatch")) throw new Error("Flagged as a different email after switching to the invited one");
    const { application } = await internal(`/applications/${REF}`);
    const flags = Object.fromEntries(application.invitations.map((i) => [i.name, i.flags.map((f) => f.code)]));
    if (!flags["Sam Example"].includes("switched_account")) throw new Error(`Switch not flagged: ${JSON.stringify(flags)}`);
    if (!flags["Kim Example"].includes("link_reused")) throw new Error(`Second account's attempt not flagged: ${JSON.stringify(flags)}`);
    if (!flags["Sam Example"].includes("name_differs")) throw new Error("Different name not flagged");
    const sam = application.invitations.find((i) => i.name === "Sam Example");
    await ops.goto(`${BASE}/operational/references/${REF}/people/${sam.inviteId}`);
    const notes = await ops.textContent("#review-flags");
    if (!notes.includes(`First signed in as ${SIM_EMAIL}`)) throw new Error(`Review notes: ${notes}`);
    console.log(`     flags: ${Object.entries(flags).map(([n, f]) => `${n}: ${f.join(", ")}`).join("; ")}`);
  });
  await step("caseworker sees what One Login returned for a person, masked by default", async () => {
    await ops.goto(`${BASE}/operational/references/${REF}`);
    await ops.click(".person-link"); // Kim, the first person invited
    await expectOn(ops, "#verified-name");
    if (!(await ops.textContent("#vot")).includes("P2")) throw new Error("Level of confidence missing");
    if ((await ops.textContent("#signature")).trim() !== "Valid") throw new Error(`Signature: ${await ops.textContent("#signature")}`);
    if (!(await ops.$("#review-by"))) throw new Error("No review-by date");
    if ((await ops.textContent("#access-count")).trim() !== "0") throw new Error("Access counted without a view");
    if (await ops.$("#raw-credential")) throw new Error("Raw credential shown without asking");
  });
  await step("viewing full details is recorded, with the raw credential", async () => {
    await ops.click("#view-full");
    await ops.waitForSelector("#raw-credential", { state: "attached" });
    if ((await ops.textContent("#access-count")).trim() !== "1") throw new Error("Full view not recorded");
  });
  await step("back office API: fetch, redact and delete the evidence", async () => {
    const { application } = await internal(`/applications/${REF}`);
    const kim = application.invitations.find((i) => i.name === "Kim Example");
    const { evidence } = await internal(`/identity-checks/${kim.identityCheckId}/evidence`);
    if (!evidence.coreIdentityJWT || !evidence.credentialSignatureValid) throw new Error("Signed credential not kept or not valid");
    if (!evidence.identity.names.length || !evidence.identity.birthDates.length) throw new Error("Name or date of birth missing");
    const bad = await internalRaw(`/identity-checks/${kim.identityCheckId}/evidence/redact`, { method: "POST", body: { fields: ["everything"] } });
    if (bad.status !== 400) throw new Error(`Bad redaction accepted: ${bad.status}`);
    const { redactions } = await internal(`/identity-checks/${kim.identityCheckId}/evidence/redact`, { method: "POST", body: { fields: ["addresses"] } });
    if (redactions[0].fields[0] !== "addresses") throw new Error("Redaction not recorded");
    if ((await internal(`/identity-checks/${kim.identityCheckId}/evidence`)).evidence.addresses !== null) throw new Error("Address not removed");
    if ((await internalRaw(`/identity-checks/${kim.identityCheckId}/evidence`, { method: "DELETE" })).status !== 204) throw new Error("Delete failed");
    if ((await internalRaw(`/identity-checks/${kim.identityCheckId}/evidence`)).status !== 410) throw new Error("Deleted evidence still served");
    await ops.goto(`${BASE}/operational/references/${REF}/people/${kim.inviteId}`);
    await ops.waitForSelector("#evidence-deleted");
  });
  await step("back office API sees both people's identity checks and invitations", async () => {
    const { application } = await internal(`/applications/${REF}`);
    console.log(`     ${REF}: ${application.invitations.map((i) => `${i.name} (${i.statusText}${i.emailMismatch ? ", different email" : ""})`).join(", ")}`);
    if (application.parties.length !== 2 || application.parties.some((p) => p.status !== "identity_confirmed")) {
      throw new Error(`Unexpected parties: ${JSON.stringify(application.parties.map((p) => p.status))}`);
    }
    if (application.invitations.some((i) => "lastTokenKey" in i)) throw new Error("Link key exposed");
  });
  await step("someone already proven uses their identity for a new invitation", async () => {
    const link = await inviteTo(await createReference(`${REF}-2`), "Sam Example", "sam@example.com");
    await acceptInvite(link);
    await page.click("#reuse-identity");
    await page.waitForSelector("#confirmation-ref");
    await page.goto(`${BASE}/account`);
    const usedFor = await page.textContent("#identity-used-for");
    if (!usedFor.includes(REF) || !usedFor.includes(`${REF}-2`)) throw new Error(`Identity not shown as used for both: ${usedFor}`);
  });
  await step("back office: one identity check, used for two applications", async () => {
    const [a, b] = await Promise.all([internal(`/applications/${REF}`), internal(`/applications/${REF}-2`)]);
    const id = b.application.parties[0].identityCheckId;
    if (!id || !a.application.parties.some((p) => p.identityCheckId === id)) throw new Error("Applications do not share the check");
    const { identityCheck } = await internal(`/identity-checks/${id}`);
    if (identityCheck.usedFor.length !== 2) throw new Error(`Expected 2 applications: ${identityCheck.usedFor}`);
  });
  await step("operational: no resend once someone is confirmed", async () => {
    await ops.goto(`${BASE}/operational/references/${REF}-2`);
    if (await ops.$("#checks form")) throw new Error("Resend offered for a confirmed person");
  });
  await step("proving again later doesn't move an application to the new check", async () => {
    const before = (await internal(`/applications/${REF}-2`)).application.parties[0];
    await page.goto(`${BASE}/prove-your-identity`);
    await page.click("#continue-to-one-login");
    await page.click("#confirm-details");
    const after = (await internal(`/applications/${REF}-2`)).application.parties[0];
    if (after.identityCheckId !== before.identityCheckId) throw new Error("Application moved to the new check");
    const { user } = await internal(`/users/${after.userId}`);
    if (user.identity.checkId === before.identityCheckId) throw new Error("No new check recorded");
    const old = (await internal(`/identity-checks/${before.identityCheckId}`)).identityCheck;
    if (old.usedFor.length !== 2) throw new Error("Earlier check lost its applications");
  });
  await ctx.close();

  // Someone with no invitation: their identity is theirs, linked later (or never).
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}`, email: SIM_EMAIL } });
  ctx = await browser.newContext(creds);
  page = await ctx.newPage();
  await step("proves identity without an application", async () => {
    await page.goto(`${BASE}/start`);
    await page.click("#prove-identity");
    if (await page.$("#reference")) throw new Error("Asked to type a reference");
    await page.click("#continue-to-one-login");
    await page.click("#confirm-details");
    await page.waitForSelector("#no-application");
    await page.goto(`${BASE}/account`);
    const usedFor = await page.textContent("#identity-used-for");
    if (!usedFor.includes("not linked")) throw new Error(`Expected no application: ${usedFor}`);
    if (await page.$("#applications")) throw new Error("Applications listed for someone with none");
  });
  await step("later invited: uses that identity, linked without proving again", async () => {
    const link = await inviteTo(await createReference(`${REF}-3`), "Jo Example", SIM_EMAIL, "attorney");
    await acceptInvite(link);
    await page.click("#reuse-identity");
    await page.goto(`${BASE}/account`);
    if (!(await page.textContent("#identity-used-for")).includes(`${REF}-3`)) throw new Error("Not linked");
  });
  // This person is signed in with a proven identity, and gets hold of links that aren't theirs.
  await step("someone else's invitation can't be joined by going straight to a later page", async () => {
    const get = (path) => page.request.get(path.startsWith("http") ? path : `${BASE}${path}`, { maxRedirects: 0 });
    const linkedTo = async (ref) => (await internal(`/applications/${ref}`)).application.parties;
    const unclaimedRef = await createReference(`${REF}-X`);
    const unclaimed = await inviteTo(unclaimedRef, "Alex Example", "alex@example.com");
    const before = (await linkedTo(REF)).length;
    // linkA was used by person A; the other has not been claimed by anyone.
    for (const link of [linkA, unclaimed]) {
      for (const attempt of [
        () => page.request.post(`${BASE}/invite/use-identity`, { maxRedirects: 0 }),
        () => get("/invite/use-identity"),
        () => get("/prove-your-identity"),
        () => get("/prove-your-identity/start"),
      ]) {
        await get(`${link}/continue`); // don't follow the redirect to the account check
        const res = await attempt();
        const to = res.headers().location;
        if (to !== "/invite/continue") throw new Error(`Not sent back to the account check: ${res.status()} ${to}`);
      }
    }
    if ((await linkedTo(REF)).length !== before) throw new Error("Joined an application through a used invitation");
    if ((await linkedTo(unclaimedRef)).length) throw new Error("Joined an application without claiming the invitation");
    await page.goto(`${BASE}/account`);
    if ((await page.textContent("#applications")).includes(`${REF}-X`)) throw new Error("Application added to the account");
  });
  await step("operational: resending an invitation replaces the old link", async () => {
    const ref = await createReference(`${REF}-4`);
    const first = await inviteTo(ref, "Pat Example", "pat@example.com");
    await ops.goto(`${BASE}/operational/references/${ref}`);
    await ops.click("#checks form button");
    await ops.waitForSelector("#invite-url");
    const second = (await ops.textContent("#invite-url")).trim();
    if (second === first) throw new Error("Same link after resend");
    await page.goto(first);
    await page.waitForSelector("#invite-invalid");
    await page.goto(second);
    await page.waitForSelector("#accept-invite");
  });
  await ctx.close();

  // Signed in with an account whose email differs from the invitation.
  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}`, email: SIM_EMAIL } });
  ctx = await browser.newContext(creds);
  page = await ctx.newPage();
  await step("continues with a different account: claimed, then flagged for caseworkers", async () => {
    const ref = await createReference(`${REF}-5`);
    const link = await inviteTo(ref, "Geoffrey Hearnshaw", "old.address@example.com");
    await acceptInvite(link);
    await page.waitForSelector("#continue-with-account", { timeout: 10000 });
    await page.click("#continue-with-account");
    await page.click("#continue-to-one-login");
    await page.click("#confirm-details");
    await page.waitForSelector("#confirmation");
    await checksTable(ref);
    if (!(await ops.$(".email-mismatch")) || !(await ops.$("#needs-review"))) throw new Error("Different email not flagged");
    await ops.click(".person-link");
    const notes = await ops.textContent("#review-flags");
    if (!notes.includes("Invited at old.address@example.com")) throw new Error(`Review notes: ${notes}`);
    if (notes.includes("name confirmed")) throw new Error("Same name flagged as different");
  });
  await ctx.close();

  await simConfig({ responseConfiguration: { sub: `urn:fdc:gov.uk:2022:${randomUUID()}` } });
  ctx = await browser.newContext(creds);
  page = await ctx.newPage();
  await step("invitation isn't for them: signed out, link unclaimed, flagged", async () => {
    const ref = await createReference(`${REF}-6`);
    const link = await inviteTo(ref, "Lee Example", "lee@example.com");
    await page.goto(link);
    if ((await page.textContent("#landing-email")).trim() !== "lee@example.com") throw new Error("Landing page doesn't name the invited email");
    await page.click("#accept-invite");
    await page.click("#not-for-me", { timeout: 10000 });
    await page.waitForSelector("#not-for-you", { timeout: 15000 });
    await page.goto(`${BASE}/account`);
    await page.waitForURL(/session-expired/); // signed out
    const t = await checksTable(ref);
    if (!t.includes("Opened by someone it wasn't for")) throw new Error(`Status: ${t}`);
    const { application } = await internal(`/applications/${ref}`);
    const [lee] = application.invitations;
    if (lee.userId || !lee.flags.some((f) => f.code === "not_for_them")) throw new Error("Claimed, or not flagged");
    await page.goto(link);
    await page.waitForSelector("#accept-invite"); // still works for the right person
  });
  await ctx.close();
  await opsCtx.close();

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
  await simConfig({ responseConfiguration: { sub: original.responseConfiguration?.sub, email: original.responseConfiguration?.email ?? SIM_EMAIL, returnCodes: [] } }).catch(() => {});
  await browser.close();
}
