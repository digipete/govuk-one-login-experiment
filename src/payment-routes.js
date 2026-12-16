// Pay a fee: a form that joins a GOV.UK One Login sign-in to a GOV.UK Pay payment.
//
// It is separate from the identity journey: it adds its own routes, pages and records, reads what
// the identity side knows (sign-in, confirmed name, applications) and never changes any of it.
//
//   /payments       your payments, and Pay a fee
//   /pay            choose what to pay for, the application, the name and email (prefilled from One Login)
//   /pay/check      check your answers
//   POST /pay/start create the payment with GOV.UK Pay, then send the browser to Pay's own pages
//   /pay/return/:id Pay sends the person back here. We ask Pay what happened (GET /v1/payments/{id})
//   /pay/done/:id   the outcome: paid, declined, cancelled, timed out or an error
//   /operational/payments     staff: payments for an application reference
//   GET /internal/v1/payments?application=REF   HMLR's systems (IAM-signed, like the rest of /internal)
//   POST /webhooks/govuk-pay  Pay tells us about changes the person never came back for (mounted in server.js)
//
// What One Login gives the payment:
//   - who is paying: the payment is recorded against our user ID (from `sub`), never Pay's or One Login's IDs
//   - the email address, so Pay can send its confirmation email
//   - for a confirmed identity (P2), the verified name, prefilled as the cardholder name
//   - the language: Welsh journey settings give Pay's Welsh pages
//   - which applications they're on, so the payment is linked to one
import express from "express";
import { config } from "./config.js";
import { log, metric, requestContext } from "./log.js";
import { getProfile } from "./users.js";
import { readSettings } from "./settings.js";
import { esc, layout } from "./service.js";
import { invitationRows } from "./invitations.js";
import { getApplication, normaliseReference } from "./applications.js";
import { cancelPayment, createPayment, getPayment as payGet, payEnabled, verifyWebhookSignature } from "./pay.js";
import {
  FEES, applyState, getPayment as getStored, newReturnId, outcome, paymentForReturn, paymentReference, paymentsFor,
  paymentsForApplication, pounds, recordPayment,
} from "./payments.js";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The confirmed name from the core identity credential (read only).
function nameOf(identity) {
  const parts = identity?.vc?.credentialSubject?.name?.[0]?.nameParts ?? [];
  const given = parts.filter((p) => p.type === "GivenName").map((p) => p.value);
  const family = parts.filter((p) => p.type === "FamilyName").map((p) => p.value);
  return [...given, ...family].join(" ") || null;
}

// Styles only these pages need, kept here so the shared stylesheet is unchanged.
const STYLE = `<style>.pay .form-group .msg{color:#d4351c;font-weight:700;margin:0 0 10px}
.pay .form-group.error{border-left:5px solid #d4351c;padding-left:15px}</style>`;
const payPage = (title, body, req) => layout(title, `${STYLE}<div class="pay">${body}</div>`, req);
const staffPage = (title, body, req) => layout(title, body, req, { area: "operational" });
const statusTag = (o) => `<strong class="status ${o.kind === "paid" ? "done" : o.kind === "pending" ? "wait" : "bad"}">${esc(o.text)}</strong>`;
const date = (iso) =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Europe/London" });

function errorSummary(errors) {
  if (!errors.length) return "";
  return `<div class="error-summary" role="alert" tabindex="-1"><h2>There is a problem</h2><ul>${errors
    .map((e) => `<li><a href="#${esc(e.field)}">${esc(e.message)}</a></li>`)
    .join("")}</ul></div>`;
}
const errFor = (errors, field) => errors.find((e) => e.field === field)?.message;
const fieldError = (errors, field) => (errFor(errors, field) ? `<p class="msg" id="${field}-error">${esc(errFor(errors, field))}</p>` : "");

// Fees that need a confirmed identity before they can be paid (identity first, then payment).
const NEEDS_IDENTITY = new Set(["application"]);

async function formContext(req) {
  const u = req.session.user;
  const profile = await getProfile(u.userId);
  return {
    verifiedName: nameOf(u.identity),
    email: u.userinfo?.email ?? "",
    applications: profile?.applications ?? [],
    identityConfirmed: Boolean(u.identity),
  };
}

function formPage(req, ctx, { values = {}, errors = [] } = {}) {
  const fees = Object.entries(FEES)
    .map(([id, f]) => {
      const locked = NEEDS_IDENTITY.has(id) && !ctx.identityConfirmed;
      return `<div class="choice"><input type="radio" id="fee-${id}" name="fee" value="${id}"${values.fee === id ? " checked" : ""}${locked ? " disabled" : ""}>
        <label for="fee-${id}">${esc(f.label)} <strong>${esc(pounds(f.amount))}</strong><small>${esc(f.hint)}${
          locked ? '. You need to <a href="/prove-your-identity">prove your identity</a> first' : ""
        }</small></label></div>`;
    })
    .join("");
  const appChoices = ctx.applications.length
    ? `<fieldset class="form-group${errFor(errors, "application") ? " error" : ""}" id="application"><legend>Which application is this for?</legend>
        ${fieldError(errors, "application")}
        ${ctx.applications
          .map(
            (ref) => `<div class="choice"><input type="radio" id="application-${esc(ref)}" name="application" value="${esc(ref)}"${
              values.application === ref ? " checked" : ""
            }><label for="application-${esc(ref)}">${esc(ref)}</label></div>`
          )
          .join("")}
        <div class="choice"><input type="radio" id="application-none" name="application" value="none"${values.application === "none" ? " checked" : ""}>
          <label for="application-none">It's not for an application</label></div></fieldset>`
    : "";
  const nameField = ctx.verifiedName
    ? `<div class="field"><label for="name">Name</label><p class="hint" id="name-hint">From your confirmed identity. We'll fill in the name on the card for you, and you can change it on the payment page.</p>
         <input id="name" name="name" value="${esc(ctx.verifiedName)}" readonly aria-describedby="name-hint"></div>`
    : `<div class="field${errFor(errors, "name") ? " error" : ""}"><label for="name">Full name</label>
         <p class="hint" id="name-hint">For the receipt. Prove your identity first and we'll use your confirmed name.</p>${fieldError(errors, "name")}
         <input id="name" name="name" value="${esc(values.name ?? "")}" autocomplete="name" spellcheck="false" aria-describedby="name-hint${errFor(errors, "name") ? " name-error" : ""}"></div>`;
  return payPage(
    `${errors.length ? "Error: " : ""}Pay a fee`,
    `${errorSummary(errors)}<span class="caption">${esc(config.serviceName)}</span><h1>Pay a fee</h1>
     <p>You'll pay on GOV.UK Pay, then come back here.</p>
     <form method="post" action="/pay" novalidate>
       <fieldset class="form-group${errFor(errors, "fee") ? " error" : ""}" id="fee"><legend>What are you paying for?</legend>
         ${fieldError(errors, "fee")}${fees}</fieldset>
       ${appChoices}
       ${nameField}
       <div class="field${errFor(errors, "email") ? " error" : ""}"><label for="email">Email address</label>
         <p class="hint" id="email-hint">GOV.UK Pay will send your payment confirmation here. This is the email address you sign in to GOV.UK One Login with.</p>${fieldError(errors, "email")}
         <input id="email" name="email" type="email" value="${esc(values.email ?? ctx.email)}" autocomplete="email" spellcheck="false" aria-describedby="email-hint${errFor(errors, "email") ? " email-error" : ""}"></div>
       <button class="btn" type="submit" id="continue">Continue</button>
     </form>
     <div class="inset">This is a prototype. The fees are examples. ${config.pay?.real ? "It uses a GOV.UK Pay test account, so" : "Payments go to a stand-in for GOV.UK Pay, so"} only test card numbers work and no money is taken.</div>
     <p><a href="/payments">Back to your payments</a></p>`,
    req
  );
}

function validate(body, ctx) {
  const errors = [];
  const fee = FEES[body.fee] ? body.fee : undefined;
  if (!fee) errors.push({ field: "fee", message: "Select what you are paying for" });
  else if (NEEDS_IDENTITY.has(fee) && !ctx.identityConfirmed)
    errors.push({ field: "fee", message: "Prove your identity before you pay the application fee" });
  let application;
  if (ctx.applications.length) {
    if (body.application === "none") application = null;
    else if (ctx.applications.includes(body.application)) application = body.application;
    else errors.push({ field: "application", message: "Select which application this is for" });
  } else application = null;
  // A confirmed identity's name can't be changed here: it is what One Login confirmed.
  const name = ctx.verifiedName ?? String(body.name ?? "").trim().slice(0, 100);
  if (!name) errors.push({ field: "name", message: "Enter your full name" });
  const email = String(body.email ?? "").trim().slice(0, 254);
  if (!email) errors.push({ field: "email", message: "Enter your email address" });
  else if (!EMAIL.test(email)) errors.push({ field: "email", message: "Enter an email address in the correct format, like name@example.com" });
  return { errors, values: { fee, application, name, email } };
}

function outcomePage(req, p, { signedIn }) {
  const o = outcome(p);
  const fee = FEES[p.feeId];
  const details = `<table class="summary" id="payment-summary"><tbody>
      <tr><th scope="row">Payment reference</th><td id="payment-reference">${esc(p.reference)}</td></tr>
      <tr><th scope="row">What for</th><td>${esc(fee?.label ?? p.description)}</td></tr>
      ${p.applicationRef ? `<tr><th scope="row">Application</th><td id="payment-application">${esc(p.applicationRef)}</td></tr>` : ""}
      <tr><th scope="row">Amount</th><td id="payment-amount">${esc(pounds(p.amount))}</td></tr>
    </tbody></table>`;
  const again = signedIn ? `<a class="btn" href="/pay?fee=${esc(p.feeId)}" id="try-again">Try again</a>` : `<a class="btn" href="/start" id="sign-in-again">Sign in to try again</a>`;
  const bodies = {
    paid: `<div class="panel" id="payment-confirmation"><h1>Payment received</h1><p>Your payment reference<br><strong>${esc(p.reference)}</strong></p></div>
      <p>We've received your payment of <strong>${esc(pounds(p.amount))}</strong>. GOV.UK Pay has sent a confirmation email.</p>${details}
      <h2>What happens next</h2><p>In a real service, we would now carry on with your ${p.applicationRef ? "application" : "request"}.</p>
      ${signedIn ? '<p><a href="/payments" id="your-payments">Your payments</a></p>' : ""}`,
    pending: `<h1 id="payment-pending">Your payment is not finished</h1>
      <p>GOV.UK Pay has not told us your payment is complete yet.</p>${details}
      <p>If you closed the payment page, wait 90 minutes for it to time out, then try again. You will not be charged twice.</p>
      <a class="btn secondary" href="${esc(req.originalUrl)}" id="check-again">Check again</a>`,
    declined: `<h1 id="payment-declined">Your payment was declined</h1><p>Your card was not accepted. You have not been charged.</p>${details}
      <p>You can try again with a different card.</p>${again}`,
    cancelled: `<h1 id="payment-cancelled">You cancelled your payment</h1><p>You have not been charged.</p>${details}${again}`,
    expired: `<h1 id="payment-expired">Your payment timed out</h1><p>You did not finish your payment within 90 minutes. You have not been charged.</p>${details}${again}`,
    error: `<h1 id="payment-error">Sorry, there is a problem with the payment service</h1><p>You have not been charged.</p>${details}
      <p>Try again later.</p>${again}`,
  };
  return payPage(o.kind === "paid" ? "Payment received" : o.text, bodies[o.kind] ?? bodies.error, req);
}

export function paymentRoutes() {
  const r = express.Router();
  r.use("/pay", express.urlencoded({ extended: false, limit: "4kb" }));
  r.use("/pay", (req, res, next) => (payEnabled() ? next() : res.status(404).send(layout("Page not found", "<h1>Page not found</h1><p>Payments are not switched on for this environment.</p>", req))));
  const signedIn = (req, res, next) => (req.session.user ? next() : res.redirect("/session-expired"));
  // Our forms only: the session cookie is SameSite=Lax, and the Origin check refuses other sites too.
  const sameOrigin = (req, res, next) => {
    const origin = req.get("origin");
    if (origin && origin !== new URL(config.baseUrl).origin) return res.status(403).send("Forbidden");
    next();
  };

  r.get("/pay", signedIn, async (req, res, next) => {
    try {
      const ctx = await formContext(req);
      const draft = req.session.payDraft ?? {};
      const fee = FEES[req.query.fee] ? req.query.fee : draft.fee;
      res.send(formPage(req, ctx, { values: { ...draft, fee, application: draft.application === null ? "none" : draft.application } }));
    } catch (err) {
      next(err);
    }
  });

  r.post("/pay", signedIn, sameOrigin, async (req, res, next) => {
    try {
      const ctx = await formContext(req);
      const { errors, values } = validate(req.body, ctx);
      if (errors.length) {
        return res.status(400).send(formPage(req, ctx, { values: { ...req.body, fee: values.fee ?? req.body.fee }, errors }));
      }
      req.session.payDraft = values;
      req.session.save((err) => (err ? next(err) : res.redirect(303, "/pay/check")));
    } catch (err) {
      next(err);
    }
  });

  r.get("/pay/check", signedIn, (req, res) => {
    const d = req.session.payDraft;
    if (!d) return res.redirect("/pay");
    const fee = FEES[d.fee];
    // This page's form leads to Pay's pages, so only here does form-action also allow Pay.
    res.set("Content-Security-Policy", res.get("Content-Security-Policy").replace("form-action 'self'", `form-action 'self' ${config.pay.frontendOrigin}`));
    const change = (field) => `<a href="/pay#${field}">Change<span class="skip"> ${field}</span></a>`;
    res.send(
      layout(
        "Check your answers before you pay",
        `<span class="caption">Pay a fee</span><h1>Check your answers before you pay</h1>
         <table class="summary" id="check-answers"><tbody>
           <tr><th scope="row">What for</th><td id="check-fee">${esc(fee.label)}</td><td>${change("fee")}</td></tr>
           ${d.application !== undefined ? `<tr><th scope="row">Application</th><td id="check-application">${esc(d.application ?? "Not for an application")}</td><td>${change("application")}</td></tr>` : ""}
           <tr><th scope="row">Name</th><td id="check-name">${esc(d.name)}</td><td>${req.session.user.identity ? '<span class="small">Confirmed by GOV.UK One Login</span>' : change("name")}</td></tr>
           <tr><th scope="row">Email address</th><td id="check-email">${esc(d.email)}</td><td>${change("email")}</td></tr>
           <tr><th scope="row">Amount</th><td id="check-amount"><strong>${esc(pounds(fee.amount))}</strong></td><td></td></tr>
         </tbody></table>
         <p>You'll go to GOV.UK Pay to enter your card details. Your name and email address will be filled in for you.</p>
         <form method="post" action="/pay/start"><button class="btn" type="submit" id="continue-to-payment">Continue to payment</button></form>
         <p><a href="/pay">Go back and change your answers</a></p>`,
        req
      )
    );
  });

  r.post("/pay/start", signedIn, sameOrigin, async (req, res, next) => {
    try {
      const d = req.session.payDraft;
      if (!d) return res.redirect(303, "/pay");
      // Check again: the answers may be from before an identity check was lost or the session moved on.
      const ctx = await formContext(req);
      const { errors, values } = validate({ ...d, application: d.application ?? "none" }, ctx);
      if (errors.length) return res.status(400).send(formPage(req, ctx, { values: d, errors }));
      const fee = FEES[values.fee];
      const returnId = newReturnId();
      const reference = paymentReference(values.application, returnId);
      const payment = await createPayment({
        amount: fee.amount,
        reference,
        description: `${fee.label}${values.application ? ` for ${values.application}` : ""}`,
        returnUrl: `${config.baseUrl}/pay/return/${returnId}`,
        email: values.email,
        cardholderName: values.name,
        language: readSettings(req).uiLocales,
        // Shown in Pay's admin tool. Our IDs only: no names, emails or One Login identifiers.
        metadata: { service: "assent", user_id: req.session.user.userId, fee: values.fee, ...(values.application ? { application: values.application } : {}) },
      });
      await recordPayment({
        payment, returnId, userId: req.session.user.userId, applicationRef: values.application,
        feeId: values.fee, description: fee.label,
      });
      metric("PaymentStarted", 1, { requestId: req.requestId, fee: values.fee });
      log("info", "payment created", { requestId: req.requestId, paymentId: payment.payment_id, reference, amount: fee.amount, applicationRef: values.application });
      delete req.session.payDraft;
      req.session.save((err) => (err ? next(err) : res.redirect(303, payment._links.next_url.href)));
    } catch (err) {
      if (err.payStatus) {
        metric("PaymentCreateFailed", 1, { requestId: req.requestId, status: err.payStatus });
        return res.status(502).send(
          layout(
            "Sorry, there is a problem with the payment service",
            `<h1>Sorry, there is a problem with the payment service</h1><p>You have not been charged. Try again later.</p>
             <details><summary>Technical details (for testers)</summary><div class="inner"><p id="pay-error">${esc(err.message)}${
               err.body?.description ? `: ${esc(err.body.description)}` : ""
             }</p><p>Reference: ${esc(req.requestId)}</p></div></details>
             <a class="btn" href="/pay/check">Try again</a>`,
            req
          )
        );
      }
      next(err);
    }
  });

  // Pay's return_url. Anyone can visit it, so it reveals nothing personal, and the status shown
  // always comes from asking Pay. It works without our session (Pay's 90 minutes outlast our hour).
  r.get("/pay/return/:returnId", async (req, res, next) => {
    try {
      const p = await paymentForReturn(req.params.returnId);
      if (!p) return res.status(404).send(layout("Payment not found", '<h1 id="payment-not-found">We could not find that payment</h1><p>Check you used the full link.</p>', req));
      const state = (await payGet(p.paymentId)).state;
      const updated = await applyState(p.paymentId, state, "return");
      const o = outcome(updated);
      metric("PaymentReturned", 1, { requestId: req.requestId, outcome: o.kind });
      log("info", "payment return", { requestId: req.requestId, paymentId: p.paymentId, status: updated.status, code: updated.failureCode });
      res.redirect(303, `/pay/done/${req.params.returnId}`);
    } catch (err) {
      next(err);
    }
  });

  r.get("/pay/done/:returnId", async (req, res, next) => {
    try {
      const p = await paymentForReturn(req.params.returnId);
      if (!p) return res.status(404).send(layout("Payment not found", '<h1 id="payment-not-found">We could not find that payment</h1>', req));
      // Still going? Ask Pay again (the person may have come back before Pay finished).
      const fresh = p.finished ? p : await applyState(p.paymentId, (await payGet(p.paymentId)).state, "check");
      const mine = req.session.user?.userId === fresh.userId;
      res.send(outcomePage(req, fresh, { signedIn: mine }));
    } catch (err) {
      next(err);
    }
  });

  // Your payments, and the way in to Pay a fee. Unfinished ones are checked with Pay, because
  // people close the tab and never come back to the return_url.
  r.get("/payments", (req, res, next) => (payEnabled() ? next() : res.status(404).send(layout("Page not found", "<h1>Page not found</h1>", req))));
  r.get("/payments", signedIn, async (req, res, next) => {
    try {
      const list = await Promise.all(
        (await paymentsFor(req.session.user.userId)).map(async (p) =>
          p.finished ? p : applyState(p.paymentId, (await payGet(p.paymentId)).state, "payments page").catch(() => p)
        )
      );
      const rows = list
        .map((p) => {
          const o = outcome(p);
          return `<tr><td data-l="Reference"><a href="/pay/done/${esc(p.returnId)}">${esc(p.reference)}</a><span class="small" style="display:block">${esc(date(p.createdAt))}</span></td>
            <td data-l="What for">${esc(FEES[p.feeId]?.label ?? p.description)}${p.applicationRef ? `<span class="small" style="display:block">${esc(p.applicationRef)}</span>` : ""}</td>
            <td data-l="Amount">${esc(pounds(p.amount))}</td><td data-l="Status">${statusTag(o)}${
              o.kind === "pending"
                ? `<form method="post" action="/pay/cancel/${esc(p.returnId)}"><button class="btn secondary" type="submit" style="margin:5px 0 0;font-size:16px">Cancel</button></form>`
                : ""
            }</td></tr>`;
        })
        .join("");
      res.send(
        payPage(
          "Your payments",
          `<span class="caption">${esc(config.serviceName)}</span><h1>Your payments</h1>
           <a class="btn" href="/pay" id="pay-a-fee">Pay a fee</a>
           ${list.length
             ? `<table class="table stack" id="payments"><thead><tr><th scope="col">Reference</th><th scope="col">What for</th><th scope="col">Amount</th><th scope="col">Status</th></tr></thead><tbody>${rows}</tbody></table>`
             : '<p id="no-payments">You have not made any payments.</p>'}
           <p><a href="/account">Go to your account</a></p>`,
          req
        )
      );
    } catch (err) {
      next(err);
    }
  });

  // Staff: payments for an application reference. Behind the prototype password, like the other
  // operational screens. Read only.
  r.get("/operational/payments", async (req, res, next) => {
    try {
      if (!payEnabled()) return res.status(404).send(staffPage("Page not found", "<h1>Page not found</h1>", req));
      const ref = req.query.reference ? normaliseReference(req.query.reference) : null;
      const form = `<form method="get" action="/operational/payments"><div class="field"><label for="reference">Application reference</label>
          <input id="reference" name="reference" value="${esc(ref ?? req.query.reference ?? "")}" spellcheck="false" autocomplete="off"></div>
          <button class="btn" type="submit" id="find-payments">Find payments</button></form>`;
      if (!ref) return res.send(staffPage("Payments", `<h1>Payments</h1>${form}<p><a href="/operational">Back to operational home</a></p>`, req));
      const [payments, app] = await Promise.all([paymentsForApplication(ref), getApplication(ref)]);
      const people = Object.fromEntries(invitationRows(app ?? {}).filter((x) => x.userId).map((x) => [x.userId, x.name]));
      const table = payments.length
        ? `<table class="table stack" id="payments"><caption>Payments for ${esc(ref)}</caption>
           <thead><tr><th scope="col">Reference</th><th scope="col">What for</th><th scope="col">Paid by</th><th scope="col">Amount</th><th scope="col">Status</th><th scope="col">GOV.UK Pay ID</th></tr></thead>
           <tbody>${payments
             .map(
               (p) => `<tr><td data-l="Reference"><strong>${esc(p.reference)}</strong><span class="small" style="display:block">${esc(date(p.createdAt))}</span></td>
             <td data-l="What for">${esc(FEES[p.feeId]?.label ?? p.description)}</td>
             <td data-l="Paid by">${esc(people[p.userId] ?? "Signed-in person")}</td>
             <td data-l="Amount">${esc(pounds(p.amount))}</td>
             <td data-l="Status">${statusTag(outcome(p))}</td>
             <td data-l="GOV.UK Pay ID"><code>${esc(p.paymentId)}</code></td></tr>`
             )
             .join("")}</tbody></table>`
        : `<p id="no-payments">No payments for ${esc(ref)}.</p>`;
      res.send(
        staffPage(
          `Payments for ${ref}`,
          `<span class="caption">Application reference</span><h1 id="payments-title">${esc(ref)}</h1>${table}${form}
           <p>${app ? `<a href="/operational/references/${esc(ref)}">Identity checks for ${esc(ref)}</a> · ` : ""}<a href="/operational">Back to operational home</a></p>`,
          req
        )
      );
    } catch (err) {
      next(err);
    }
  });

  // A payment that isn't finished can be cancelled from the account page (Pay: POST /cancel).
  r.post("/pay/cancel/:returnId", signedIn, sameOrigin, async (req, res, next) => {
    try {
      const p = await paymentForReturn(req.params.returnId);
      if (!p || p.userId !== req.session.user.userId) return res.status(404).send(layout("Payment not found", "<h1>We could not find that payment</h1>", req));
      if (!p.finished) {
        await cancelPayment(p.paymentId).catch((err) => {
          if (err.payStatus !== 409 && err.payStatus !== 400) throw err; // already finished at Pay: just re-read it
        });
        await applyState(p.paymentId, (await payGet(p.paymentId)).state, "cancel");
      }
      res.redirect(303, `/pay/done/${req.params.returnId}`);
    } catch (err) {
      next(err);
    }
  });

  return r;
}

// Webhook endpoint. Mounted in server.js before the prototype password and the session, because
// Pay can't send either. The signature is the only thing that makes it trusted.
export function payWebhook() {
  const r = express.Router();
  r.post("/webhooks/govuk-pay", express.raw({ type: "*/*", limit: "64kb" }), async (req, res) => {
    if (!payEnabled() || !config.pay.webhookSecret) return res.status(404).end();
    if (!verifyWebhookSignature(req.body, req.get("pay-signature"))) {
      metric("PayWebhookRejected", 1, { requestId: req.requestId });
      log("warn", "GOV.UK Pay webhook with a bad signature refused", { requestId: req.requestId });
      return res.status(401).end();
    }
    try {
      const event = JSON.parse(req.body.toString("utf8"));
      // Don't trust the body's state on its own either: ask Pay for the payment's current state.
      const paymentId = String(event.resource_id ?? event.resource?.payment_id ?? "");
      if (!paymentId || !(await getStored(paymentId))) {
        log("info", "GOV.UK Pay webhook for a payment we don't know", { requestId: req.requestId, eventType: event.event_type });
        return res.status(200).end(); // 2xx, or Pay keeps retrying
      }
      const updated = await applyState(paymentId, (await payGet(paymentId)).state, `webhook:${event.event_type}`);
      log("info", "GOV.UK Pay webhook applied", { requestId: req.requestId, eventType: event.event_type, paymentId, status: updated?.status });
      res.status(200).end();
    } catch (err) {
      log("error", "GOV.UK Pay webhook failed", { requestId: req.requestId, error: err.message });
      res.status(500).end(); // Pay retries
    }
  });
  return r;
}

// IAM check for the back-office endpoint: the same rule as the identity side's /internal API.
function requireIamCaller(req, res, next) {
  if (config.internalAuth === "none") {
    req.caller = "local-dev";
    return next();
  }
  const iam = requestContext(req)?.authorizer?.iam;
  if (!iam?.userArn) return res.status(403).json({ error: "forbidden" });
  req.caller = iam.userArn;
  next();
}

// GET /internal/v1/payments?application=REF: payments for one application, for HMLR's systems.
export function payInternalApi() {
  const r = express.Router();
  r.get("/internal/v1/payments", requireIamCaller, async (req, res, next) => {
    try {
      if (!payEnabled()) return res.status(404).json({ error: "not_found" });
      const ref = normaliseReference(req.query.application);
      if (!ref) return res.status(400).json({ error: "invalid_request", error_description: "application must be a reference" });
      const payments = await paymentsForApplication(ref);
      log("info", "payments lookup", { caller: req.caller, requestId: req.requestId, applicationRef: ref, count: payments.length });
      res.set("cache-control", "no-store").json({ application: ref, payments });
    } catch (err) {
      next(err);
    }
  });
  return r;
}
