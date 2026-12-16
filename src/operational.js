// Operational (staff) screens: create a reference, invite people to prove their identity,
// and find a reference to see every identity check requested against it.
//
// Started from the thinking in the assent-identity-circle prototype (operational home, find,
// quick request, invitation preview), connected here to real GOV.UK One Login checks.
// Prototype only: protected by the prototype password, not by staff sign-in and permissions.
import express from "express";
import { config } from "./config.js";
import { log } from "./log.js";
import { normaliseReference } from "./applications.js";
import {
  INVITE_STATUS, ROLES, createReference, findReference, invitationRows, invite, isValidEmail, recentReferences, resend,
} from "./invitations.js";
import { esc, layout } from "./service.js";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { checkCredential, getEvidence, logAccess, mask } from "./evidence.js";
import { getIdentityCheck } from "./identities.js";
import { FEES, outcome, pounds } from "./payments.js";

// Payments made against an application (GOV.UK Pay), newest first.
function paymentsTable(app) {
  const list = Object.values(app.payments ?? {}).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!list.length) return "";
  const people = Object.fromEntries(invitationRows(app).filter((x) => x.userId).map((x) => [x.userId, x.name]));
  return `<table class="table stack" id="payments"><caption>Payments</caption>
    <thead><tr><th scope="col">Reference</th><th scope="col">What for</th><th scope="col">Paid by</th><th scope="col">Amount</th><th scope="col">Status</th><th scope="col">GOV.UK Pay ID</th></tr></thead>
    <tbody>${list
      .map((p) => {
        const o = outcome(p);
        return `<tr><td data-l="Reference"><strong>${esc(p.reference)}</strong><span class="small" style="display:block">${esc(date(p.createdAt, true))}</span></td>
          <td data-l="What for">${esc(FEES[p.feeId]?.label ?? p.description)}</td>
          <td data-l="Paid by">${esc(people[p.userId] ?? "Signed-in person")}</td>
          <td data-l="Amount">${esc(pounds(p.amount))}</td>
          <td data-l="Status"><strong class="status ${o.kind === "paid" ? "done" : o.kind === "pending" ? "wait" : "bad"}">${esc(o.text)}</strong></td>
          <td data-l="GOV.UK Pay ID"><code>${esc(p.paymentId)}</code></td></tr>`;
      })
      .join("")}</tbody></table>`;
}

const page = (req, title, body) => layout(title, body, req, { area: "operational" });
const date = (iso, time = false) =>
  iso
    ? new Date(iso).toLocaleString("en-GB", {
        day: "numeric", month: "long", year: "numeric", ...(time ? { hour: "numeric", minute: "2-digit" } : {}), timeZone: "Europe/London",
      })
    : "";
const statusClass = (s) =>
  s === "identity_confirmed" ? "done" : ["identity_not_confirmed", "not_finished", "details_missing"].includes(s) ? "bad" : ["sent", "opened"].includes(s) ? "wait" : "";
const statusTag = (s) => `<strong class="status ${statusClass(s)}">${esc(INVITE_STATUS[s] ?? s)}</strong>`;

function errorSummary(errors) {
  if (!errors.length) return "";
  return `<div class="error-summary" role="alert" tabindex="-1"><h2>There is a problem</h2><ul>${errors
    .map((e) => `<li><a href="#${esc(e.field)}">${esc(e.message)}</a></li>`)
    .join("")}</ul></div>`;
}
const errFor = (errors, field) => errors.find((e) => e.field === field)?.message;
function input({ id, label, hint, value, error, type = "text", attrs = "" }) {
  return `<div class="field${error ? " error" : ""}"><label for="${id}">${esc(label)}</label>
    ${hint ? `<p class="hint" id="${id}-hint">${esc(hint)}</p>` : ""}${error ? `<p class="msg" id="${id}-error">${esc(error)}</p>` : ""}
    <input id="${id}" name="${id}" type="${type}" value="${esc(value ?? "")}" spellcheck="false" autocomplete="off" ${attrs}
      ${hint || error ? `aria-describedby="${hint ? `${id}-hint` : ""}${error ? ` ${id}-error` : ""}"` : ""}></div>`;
}

// The invitation email, as the person would receive it. The link is real and works.
function emailPreview({ reference, invitation, token }) {
  const link = `${config.baseUrl}/invite/${token}`;
  return `<div class="email" aria-label="Invitation email (preview)" id="email-preview">
    <div class="meta"><p><strong>From:</strong> ${esc(config.serviceName)} identity checks</p>
      <p><strong>To:</strong> ${esc(invitation.email)}</p>
      <p><strong>Subject:</strong> Prove your identity for application ${esc(reference)}</p></div>
    <p>Dear ${esc(invitation.name)},</p>
    <p>You've been asked to prove your identity for application <strong>${esc(reference)}</strong>, where you are recorded as <strong>${esc((ROLES[invitation.role] ?? invitation.role).toLowerCase())}</strong>.</p>
    <p>You can prove your identity online using GOV.UK One Login. It usually takes about 10 minutes. You will not need to enter the application reference: this link is just for you.</p>
    <p><a href="${esc(link)}" id="invite-link">Prove your identity</a></p>
    <p>You do not need to pay anything. Proving your identity does not authorise a payment or transfer a property.</p>
    <p>If you do not recognise this email, do not select the link. Contact us and quote the reference above.</p>
    <p>${esc(config.serviceName)}</p></div>
    <p class="small">This is a prototype: no email has been sent. The link works for 28 days and only for the person who signs in with it first. Copy it to test: <code id="invite-url">${esc(link)}</code></p>`;
}

export function operationalRoutes() {
  const r = express.Router();
  r.use("/operational", express.urlencoded({ extended: false, limit: "8kb" }));
  // Browsers send the prototype password with any request, so refuse form posts from other sites.
  r.post("/operational/*splat", (req, res, next) => {
    const origin = req.get("origin");
    if (origin && origin !== new URL(config.baseUrl).origin) {
      log("warn", "operational post from another site refused", { requestId: req.requestId });
      return res.status(403).send("Forbidden");
    }
    next();
  });

  r.get("/operational", async (req, res, next) => {
    try {
      const refs = await recentReferences();
      res.send(
        page(
          req,
          "Identity checks",
          `<span class="caption">Operational view</span>
         <h1>Identity checks for applications</h1>
         <p>Create a reference for an application, invite the people who need to prove their identity, and see how their checks are going.</p>
         <h2>Add a new reference</h2>
         <p>Start a new application and invite people to it.</p>
         <a class="btn" href="/operational/references/new" id="add-reference">Add a new reference</a>
         <h2>Find a reference</h2>
         <form method="get" action="/operational/find" novalidate>
           ${input({ id: "reference", label: "Application reference", hint: "For example, ASN-4821-KQ", attrs: 'style="text-transform:uppercase"' })}
           <button class="btn" type="submit" id="find">Find</button></form>
         ${
           refs.length
             ? `<h2>Recent references</h2><ul id="recent">${refs.map((ref) => `<li><a href="/operational/references/${esc(ref)}">${esc(ref)}</a></li>`).join("")}</ul>`
             : ""
         }`
        )
      );
    } catch (err) {
      next(err);
    }
  });

  r.get("/operational/find", async (req, res, next) => {
    try {
      const raw = String(req.query.reference ?? "").trim();
      const errors = [];
      if (!raw) errors.push({ field: "reference", message: "Enter an application reference" });
      else {
        const { ref, app } = await findReference(raw);
        if (app) return res.redirect(`/operational/references/${ref}`);
        errors.push({ field: "reference", message: `No reference found for ${raw}. Check it and try again.` });
      }
      log("info", "operational reference search", { requestId: req.requestId, found: false });
      res.status(404).send(
        page(
          req,
          "Error: Find a reference",
          `${errorSummary(errors)}<h1>Find a reference</h1>
         <form method="get" action="/operational/find" novalidate>
           ${input({ id: "reference", label: "Application reference", hint: "For example, ASN-4821-KQ", value: raw, error: errFor(errors, "reference"), attrs: 'style="text-transform:uppercase"' })}
           <button class="btn" type="submit" id="find">Find</button></form>
         <p><a href="/operational">Back to operational home</a></p>`
        )
      );
    } catch (err) {
      next(err);
    }
  });

  const newReferencePage = (req, { values = {}, errors = [], existing } = {}) =>
    page(
      req,
      `${errors.length ? "Error: " : ""}Add a new reference`,
      `${errorSummary(errors)}<h1>Add a new reference</h1>
       <form method="post" action="/operational/references/new" novalidate>
         ${input({ id: "reference", label: "Application reference (optional)", hint: "Leave blank and we'll create one, like ASN-4821-KQ. Or enter an existing reference: 4 to 24 letters, numbers and hyphens.", value: values.reference, error: errFor(errors, "reference"), attrs: 'style="text-transform:uppercase"' })}
         ${existing ? `<p><a href="/operational/references/${esc(existing)}" id="open-existing">Open ${esc(existing)}</a></p>` : ""}
         ${input({ id: "description", label: "What is it for? (optional)", hint: "Shown to staff only. For example, the property address or the name of the person who died.", value: values.description, error: errFor(errors, "description") })}
         <button class="btn" type="submit" id="create-reference">Create reference</button></form>
       <p><a href="/operational">Cancel</a></p>`
    );
  r.get("/operational/references/new", (req, res) => res.send(newReferencePage(req)));
  r.post("/operational/references/new", async (req, res, next) => {
    try {
      const raw = String(req.body.reference ?? "").trim();
      const description = String(req.body.description ?? "").trim().slice(0, 200);
      const ref = raw ? normaliseReference(raw) : undefined;
      if (raw && !ref) {
        return res.status(400).send(
          newReferencePage(req, { values: { reference: raw, description }, errors: [{ field: "reference", message: "Enter a reference of 4 to 24 letters, numbers and hyphens, or leave it blank" }] })
        );
      }
      const result = await createReference({ reference: ref, description });
      if (!result.created) {
        return res.status(400).send(
          newReferencePage(req, {
            values: { reference: raw, description },
            errors: [{ field: "reference", message: `${result.reference} already exists. Open it to invite people, or enter a different reference` }],
            existing: result.reference,
          })
        );
      }
      log("info", "reference created", { requestId: req.requestId, reference: result.reference });
      res.redirect(303, `/operational/references/${result.reference}?created=1`);
    } catch (err) {
      next(err);
    }
  });

  // The reference: every identity check requested against it, and how each is going.
  r.get("/operational/references/:ref", async (req, res, next) => {
    try {
      const { ref, app } = await findReference(req.params.ref);
      if (!app) return res.redirect(`/operational/find?reference=${encodeURIComponent(req.params.ref)}`);
      const rows = invitationRows(app);
      const confirmed = rows.filter((x) => x.status === "identity_confirmed").length;
      const flagged = rows.filter((x) => x.emailMismatch).length;
      const table = rows.length
        ? `<table class="table stack" id="checks"><caption>Identity checks requested</caption>
           <thead><tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Email</th><th scope="col">Status</th><th scope="col">Confirmed as</th><th scope="col"><span class="small">Actions</span></th></tr></thead>
           <tbody>${rows
             .map(
               (x) => `<tr data-invite="${esc(x.inviteId)}">
             <td data-l="Name"><a href="/operational/references/${esc(ref)}/people/${esc(x.inviteId)}" class="person-link"><strong>${esc(x.name)}</strong></a></td>
             <td data-l="Role">${esc(x.roleText)}</td>
             <td data-l="Email">${esc(x.email)}${
               x.oneLoginEmail ? `<span class="small" style="display:block">Signed in as ${esc(x.oneLoginEmail)}</span>` : ""
             }${x.emailMismatch ? `<span class="flag email-mismatch">Different email used</span>` : ""}</td>
             <td data-l="Status">${statusTag(x.status)}<span class="small" style="display:block">${
               x.verifiedAt ? `Confirmed ${esc(date(x.verifiedAt))}` : `Sent ${esc(date(x.sentAt))}`
             }</span></td>
             <td data-l="Confirmed as">${x.verifiedName ? esc(x.verifiedName) : '<span class="small">Not yet</span>'}</td>
             <td>${
               x.status === "identity_confirmed"
                 ? ""
                 : `<form method="post" action="/operational/references/${esc(ref)}/invitations/${esc(x.inviteId)}/resend"><button class="btn secondary" type="submit" style="margin:0;font-size:16px">Resend</button></form>`
             }</td></tr>`
             )
             .join("")}</tbody></table>`
        : `<p id="no-checks">Nobody has been invited yet.</p>`;
      res.send(
        page(
          req,
          `Identity checks for ${ref}`,
          `${req.query.created ? `<div class="notice success"><h2 class="title">Reference created</h2><div class="body"><p id="created">${esc(ref)} is ready. Invite the people who need to prove their identity.</p></div></div>` : ""}
         <span class="caption">Application reference</span>
         <h1 id="reference-title">${esc(ref)}</h1>
         <table class="summary" style="max-width:640px"><tbody>
           ${app.description ? `<tr><th scope="row">What it's for</th><td>${esc(app.description)}</td></tr>` : ""}
           <tr><th scope="row">Created</th><td>${esc(date(app.createdAt, true))}</td></tr>
           <tr><th scope="row">People invited</th><td id="invited-count">${rows.length}</td></tr>
           <tr><th scope="row">Identity confirmed</th><td id="confirmed-count">${confirmed} of ${rows.length}</td></tr>
           ${flagged ? `<tr><th scope="row">Needs review</th><td>${flagged} signed in with a different email address</td></tr>` : ""}
         </tbody></table>
         <a class="btn" href="/operational/references/${esc(ref)}/invite" id="invite-person">Invite someone to prove their identity</a>
         ${table}
         <p class="small">Statuses come from each person's own GOV.UK One Login identity check. Nobody can prove someone else's identity for them.</p>
         ${paymentsTable(app)}
         <p><a href="/operational">Back to operational home</a></p>`
        )
      );
    } catch (err) {
      next(err);
    }
  });

  const invitePage = (req, ref, { values = {}, errors = [] } = {}) =>
    page(
      req,
      `${errors.length ? "Error: " : ""}Invite someone`,
      `${errorSummary(errors)}<span class="caption">${esc(ref)}</span><h1>Invite someone to prove their identity</h1>
       <form method="post" action="/operational/references/${esc(ref)}/invite" novalidate>
         ${input({ id: "name", label: "Full name", value: values.name, error: errFor(errors, "name") })}
         ${input({ id: "email", label: "Email address", hint: "We'll send the invitation here.", type: "email", value: values.email, error: errFor(errors, "email") })}
         <div class="field${errFor(errors, "role") ? " error" : ""}"><label for="role">Role</label>
           ${errFor(errors, "role") ? `<p class="msg">${esc(errFor(errors, "role"))}</p>` : ""}
           <select id="role" name="role"><option value="">Choose a role</option>${Object.entries(ROLES)
             .map(([k, v]) => `<option value="${k}"${values.role === k ? " selected" : ""}>${esc(v)}</option>`)
             .join("")}</select></div>
         <button class="btn" type="submit" id="send-invite">Send invitation</button></form>
       <p><a href="/operational/references/${esc(ref)}">Cancel</a></p>`
    );
  r.get("/operational/references/:ref/invite", async (req, res, next) => {
    try {
      const { ref, app } = await findReference(req.params.ref);
      if (!app) return res.redirect("/operational");
      res.send(invitePage(req, ref));
    } catch (err) {
      next(err);
    }
  });
  r.post("/operational/references/:ref/invite", async (req, res, next) => {
    try {
      const { ref, app } = await findReference(req.params.ref);
      if (!app) return res.redirect(303, "/operational");
      const values = {
        name: String(req.body.name ?? "").trim().slice(0, 100),
        email: String(req.body.email ?? "").trim().slice(0, 254),
        role: String(req.body.role ?? ""),
      };
      const errors = [];
      if (!values.name) errors.push({ field: "name", message: "Enter the person's full name" });
      if (!values.email) errors.push({ field: "email", message: "Enter an email address" });
      else if (!isValidEmail(values.email)) errors.push({ field: "email", message: "Enter an email address in the correct format, like name@example.com" });
      if (!ROLES[values.role]) errors.push({ field: "role", message: "Choose the person's role" });
      if (errors.length) return res.status(400).send(invitePage(req, ref, { values, errors }));
      const result = await invite(ref, values);
      if (result.duplicate) {
        return res.status(400).send(
          invitePage(req, ref, { values, errors: [{ field: "email", message: `${values.email} has already been invited to ${ref}. Resend their invitation from the reference page instead` }] })
        );
      }
      log("info", "invitation created", { requestId: req.requestId, reference: ref, inviteId: result.invitation.inviteId });
      res.send(sentPage(req, ref, result));
    } catch (err) {
      next(err);
    }
  });

  r.post("/operational/references/:ref/invitations/:inviteId/resend", async (req, res, next) => {
    try {
      const { ref, app } = await findReference(req.params.ref);
      const result = app ? await resend(ref, String(req.params.inviteId)) : undefined;
      if (!result) return res.redirect(303, app ? `/operational/references/${ref}` : "/operational");
      log("info", "invitation resent", { requestId: req.requestId, reference: ref, inviteId: result.invitation.inviteId });
      res.send(sentPage(req, ref, result, true));
    } catch (err) {
      next(err);
    }
  });

  function sentPage(req, ref, { invitation, token }, resent = false) {
    return page(
      req,
      "Invitation sent",
      `<div class="panel" id="invitation-sent"><h1>Invitation ${resent ? "sent again" : "sent"}</h1><p>to ${esc(invitation.name)}</p></div>
       ${resent ? "<p>The previous link no longer works.</p>" : ""}
       <h2>The email they'll receive</h2>
       ${emailPreview({ reference: ref, invitation, token })}
       <a class="btn" href="/operational/references/${esc(ref)}" id="back-to-reference">View identity checks for ${esc(ref)}</a>
       <a class="btn secondary" href="/operational/references/${esc(ref)}/invite" id="invite-another">Invite someone else</a>`
    );
  }

  // One person's identity check, for caseworkers. Masked by default; full details on request,
  // and every view of full details is recorded on the evidence record.
  r.get("/operational/references/:ref/people/:inviteId", async (req, res, next) => {
    try {
      const { ref, app } = await findReference(req.params.ref);
      const row = app ? invitationRows(app).find((x) => x.inviteId === req.params.inviteId) : undefined;
      if (!row) return res.redirect(app ? `/operational/references/${ref}` : "/operational");
      const full = req.query.full === "1";
      const check = row.identityCheckId ? await getIdentityCheck(row.identityCheckId) : undefined;
      let evidence = check ? await getEvidence(check.checkId) : undefined;
      if (full && evidence && !evidence.deletedAt) {
        await logAccess(check.checkId, `Full details viewed for ${ref}`);
        evidence = await getEvidence(check.checkId);
        log("info", "evidence viewed", { requestId: req.requestId, reference: ref, checkId: check.checkId });
      }
      const fmt = (iso, time = true) => (iso ? date(iso, time) : "");
      const rowsHtml = (rows) =>
        `<table class="summary"><tbody>${rows
          .filter(Boolean)
          .map(([k, v, id]) => `<tr><th scope="row">${esc(k)}</th><td${id ? ` id="${id}"` : ""}>${v}</td></tr>`)
          .join("")}</tbody></table>`;

      const request = rowsHtml([
        ["Name (as invited)", esc(row.name)],
        ["Role", esc(row.roleText)],
        ["Invited at", esc(row.email)],
        row.oneLoginEmail && [
          "Signed in to One Login as",
          `${esc(row.oneLoginEmail)}${row.emailMismatch ? `<span class="flag email-mismatch">Different from the invited email. Check this is the right person.</span>` : ""}`,
        ],
        ["Status", statusTag(row.status)],
        ["Invitation sent", esc(fmt(row.sentAt))],
        row.openedAt && ["Invitation opened", esc(fmt(row.openedAt))],
        row.verifiedAt && ["Identity confirmed", esc(fmt(row.verifiedAt))],
      ]);

      let result;
      if (!check) {
        result = row.returnCodes?.length
          ? `<p>One Login could not confirm this person's identity.</p>${rowsHtml([["Return codes", esc(row.returnCodes.map((c) => c.code ?? c).join(", "))]])}`
          : `<p id="no-result">No identity check result has been received yet.</p>`;
      } else if (!evidence) {
        result = `<p id="no-evidence">This check was completed before details were kept, so only the summary is available.</p>${rowsHtml([
          ["Outcome", statusTag(row.status)],
          ["Verified name", esc(check.name ?? "")],
          ["Level of confidence", esc(check.levelOfConfidence ?? "")],
        ])}`;
      } else if (evidence.deletedAt) {
        result = `<p id="evidence-deleted">The details of this check were deleted on ${esc(fmt(evidence.deletedAt))} (${esc(evidence.deletedBy)}).</p>`;
      } else {
        const id = evidence.identity;
        const [current, ...previous] = id.names;
        const doc = evidence.passport?.[0]
          ? { label: "UK passport", number: evidence.passport[0].documentNumber, rows: [["Expiry date", evidence.passport[0].expiryDate], ["Issuing country", evidence.passport[0].icaoIssuerCode]] }
          : evidence.drivingPermit?.[0]
          ? { label: "UK photocard driving licence", number: evidence.drivingPermit[0].personalNumber, rows: [["Issue date", evidence.drivingPermit[0].issueDate], ["Expiry date", evidence.drivingPermit[0].expiryDate], ["Issued by", evidence.drivingPermit[0].issuedBy]] }
          : null;
        const addr = (a) => [a.subBuildingName, a.buildingName, [a.buildingNumber, a.streetName].filter(Boolean).join(" "), a.addressLocality, a.postalCode].filter(Boolean).join(", ");
        const addresses = evidence.addresses ?? [];
        const credential = await checkCredential(evidence);
        result = `${rowsHtml([
          ["Outcome", statusTag(row.status)],
          ["Level of confidence", `<strong>${esc(id.vot ?? "")}</strong>${id.vot === "P2" ? " (medium confidence)" : ""}`, "vot"],
          ["Verified name", esc(current?.name ?? ""), "verified-name"],
          previous.length && ["Previous names", previous.map((n) => `${esc(n.name)}${n.validUntil ? ` <span class="small">(until ${esc(n.validUntil)})</span>` : ""}`).join("<br>")],
          ["Date of birth", esc(id.birthDates.join(", ")), "verified-dob"],
          [
            "Photo ID used",
            doc
              ? `${esc(doc.label)}<br><span id="document-number">Number ${esc(full ? doc.number : mask(doc.number))}</span>${doc.rows.map(([k, v]) => `<br><span class="small">${esc(k)}: ${esc(v ?? "not returned")}</span>`).join("")}`
              : evidence.redactions?.some((x) => x.fields.includes("documents"))
              ? "Removed (redacted)"
              : "Not returned (the document details claim wasn't requested, or another route was used)",
          ],
          [
            "Address",
            addresses.length
              ? addresses
                  .map((a) => `${esc(full ? addr(a) : `${a.addressLocality ?? ""} ${a.postalCode ?? ""}`.trim())}${full && a.uprn ? `<br><span class="small">UPRN ${esc(a.uprn)}</span>` : ""}<span class="small" style="display:block">${a.validUntil ? `Previous address, until ${esc(a.validUntil)}` : `Current address${a.validFrom ? `, from ${esc(a.validFrom)}` : ""}`}</span>`)
                  .join("")
              : "Not returned",
          ],
          [
            "Route",
            `${evidence.route.postOffice ? "Finished at a Post Office" : "Online or with the app"}<span class="small" style="display:block">Inferred by Assent. One Login doesn't say which route was used.</span>`,
          ],
          ["Credential signature", credential.ok ? `<strong class="status done" id="signature">Valid</strong> <span class="small">signed by One Login, not altered</span>` : `<strong class="status bad" id="signature">Could not be checked</strong> <span class="small">${esc(credential.reason)}</span>`],
          ["Checked by One Login", esc(fmt(id.issuedAt))],
          check.usedFor?.length > 1 && ["Also used for", esc(check.usedFor.filter((x) => x !== ref).join(", "))],
        ])}
        ${
          full
            ? `<details id="raw-credential"><summary>Raw credential (for technical checks)</summary><div class="inner">
                 ${evidence.coreIdentityJWT ? `<p>Decoded signed credential (<code>coreIdentityJWT</code>):</p><pre>${esc(JSON.stringify({ header: decodeProtectedHeader(evidence.coreIdentityJWT), payload: decodeJwt(evidence.coreIdentityJWT) }, null, 2))}</pre>` : "<p>The signed credential has been removed.</p>"}
                 <p>Other details returned by One Login:</p><pre>${esc(JSON.stringify({ address: evidence.addresses, passport: evidence.passport, drivingPermit: evidence.drivingPermit }, null, 2))}</pre></div></details>
               <p><a href="?">Hide full details</a></p>`
            : `<p><a class="btn secondary" href="?full=1" id="view-full">View full details</a><br><span class="small">Shows document numbers, full addresses and the raw credential. Each view is recorded.</span></p>`
        }
        <div class="inset"><strong>Not shared by GOV.UK One Login:</strong> evidence scores (GPG 45 strength, validity, verification and activity), contra-indicators (fraud signals) and which route the person used. One Login acts on these itself, and returns a return code instead of an identity if the check fails.</div>
        <h2>Keeping this information</h2>
        ${rowsHtml([
          ["Collected", esc(fmt(evidence.collectedAt))],
          ["Review by", `${esc(evidence.reviewBy)}<span class="small" style="display:block">${esc(evidence.reviewByNote)}</span>`, "review-by"],
          evidence.redactions?.length && ["Removed", evidence.redactions.map((x) => `${esc(x.fields.join(", "))} on ${esc(fmt(x.at))}`).join("<br>")],
          ["Full details viewed", evidence.accessLog?.length ? `<span id="access-count">${evidence.accessLog.length}</span> time${evidence.accessLog.length === 1 ? "" : "s"}, last on ${esc(fmt(evidence.accessLog.at(-1).at))}` : `<span id="access-count">0</span> times`],
        ])}
        <p class="small">HMLR's systems can fetch, redact or delete this record through the back-office API. Nothing is deleted automatically.</p>`;
      }

      res.set("cache-control", "no-store").send(
        page(
          req,
          `Identity check for ${row.name}`,
          `<span class="caption">Application ${esc(ref)}</span>
           <h1>Identity check for ${esc(row.name)}</h1>
           ${row.emailMismatch ? `<div class="warning"><i aria-hidden="true">!</i><span>This person signed in to One Login with a different email address from the one they were invited at.</span></div>` : ""}
           <h2>Request</h2>${request}
           <h2>What GOV.UK One Login returned</h2>${result}
           <p><a href="/operational/references/${esc(ref)}">Back to ${esc(ref)}</a></p>`
        )
      );
    } catch (err) {
      next(err);
    }
  });

  return r;
}
