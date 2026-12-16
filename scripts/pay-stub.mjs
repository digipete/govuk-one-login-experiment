// A stand-in for GOV.UK Pay, for local development and CI. It answers the parts of the public
// API the app uses, in the same shape, and serves a plain card page that takes Pay's test cards.
// It is not GOV.UK Pay and doesn't look like it. For the real thing, get a test API key from
// https://selfservice.payments.service.gov.uk and set PAY_API_URL=https://publicapi.payments.service.gov.uk
//
//   node scripts/pay-stub.mjs           listens on :3001 (PAY_STUB_PORT)
//
// Test cards (as on GOV.UK Pay's test accounts):
//   4444333322221111  Visa, succeeds         4000000000000002  declined (P0010)
//   5101180000000007  Mastercard, succeeds   4000000000000119  processing error (P0050)
// Also: "Cancel payment" on the card page (P0030), POST /_stub/payments/:id/expire or
// /_stub/secure/:token/expire (P0020, timed out).
// Webhooks: set PAY_STUB_WEBHOOK_URL and PAY_WEBHOOK_SECRET to have finished payments signed and sent.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import express from "express";

const PORT = Number(process.env.PAY_STUB_PORT ?? 3001);
const BASE = (process.env.PAY_STUB_URL ?? `http://localhost:${PORT}`).replace(/\/$/, "");
const API_KEY = process.env.PAY_API_KEY ?? "api_test_stub_key";
const WEBHOOK_URL = process.env.PAY_STUB_WEBHOOK_URL;
const WEBHOOK_SECRET = process.env.PAY_WEBHOOK_SECRET;

const payments = new Map(); // id -> payment
const tokens = new Map(); // one-time card page token -> id
const CARDS = {
  "4444333322221111": { ok: true, brand: "Visa" },
  "5101180000000007": { ok: true, brand: "Mastercard" },
  "4000000000000002": { ok: false, code: "P0010", status: "failed", brand: "Visa" },
  "4000000000000119": { ok: false, code: "P0050", status: "error", brand: "Visa" },
};
const MESSAGES = {
  P0010: "Payment method rejected", P0020: "Payment expired", P0030: "Payment was cancelled by the user",
  P0040: "Payment was cancelled by the service", P0050: "Payment provider returned an error",
};
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const id = () => randomBytes(16).toString("base64url").replace(/[-_]/g, "").slice(0, 26).toLowerCase();

function view(p) {
  const self = `${BASE}/v1/payments/${p.payment_id}`;
  return {
    amount: p.amount, description: p.description, reference: p.reference, language: p.language, email: p.email,
    state: p.state, payment_id: p.payment_id, payment_provider: "sandbox", created_date: p.created_date,
    return_url: p.return_url, metadata: p.metadata, delayed_capture: false, moto: false,
    card_details: p.card_details ?? null,
    ...(p.state.status === "success" ? { settlement_summary: {}, total_amount: p.amount } : {}),
    refund_summary: { status: p.state.status === "success" ? "available" : "unavailable", amount_available: p.state.status === "success" ? p.amount : 0, amount_submitted: 0 },
    _links: {
      self: { href: self, method: "GET" },
      events: { href: `${self}/events`, method: "GET" },
      refunds: { href: `${self}/refunds`, method: "GET" },
      ...(p.state.finished
        ? {}
        : {
            next_url: { href: `${BASE}/secure/${p.token}`, method: "GET" },
            next_url_post: { type: "application/x-www-form-urlencoded", params: { chargeTokenId: p.token }, href: `${BASE}/secure`, method: "POST" },
            cancel: { href: `${self}/cancel`, method: "POST" },
          }),
    },
  };
}

async function finish(p, status, code) {
  p.state = { status, finished: true, ...(code ? { code, message: MESSAGES[code] } : {}) };
  tokens.delete(p.token);
  if (!WEBHOOK_URL || !WEBHOOK_SECRET) return;
  const eventType = { success: "card_payment_succeeded", failed: "card_payment_failed", cancelled: "card_payment_cancelled", error: "card_payment_failed" }[status];
  const body = JSON.stringify({
    webhook_message_id: randomUUID(), created_date: new Date().toISOString(), resource_id: p.payment_id,
    api_version: 1, resource_type: "payment", event_type: eventType, resource: view(p),
  });
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  fetch(WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json", "pay-signature": signature }, body }).catch((err) =>
    console.error(`webhook to ${WEBHOOK_URL} failed: ${err.message}`)
  );
}

const app = express();
app.disable("x-powered-by");

// --- API ------------------------------------------------------------------------------------
const api = express.Router();
api.use(express.json({ limit: "32kb" }));
api.use((req, res, next) => (req.get("authorization") === `Bearer ${API_KEY}` ? next() : res.status(401).json({ code: "P0920", description: "Unauthorized" })));
const invalid = (res, field, description) => res.status(422).json({ field, code: "P0102", description: `Invalid attribute value: ${field}. ${description}` });

api.post("/v1/payments", (req, res) => {
  const b = req.body ?? {};
  if (!Number.isInteger(b.amount) || b.amount < 0 || b.amount > 10_000_000) return invalid(res, "amount", "Must be less than or equal to 10000000");
  if (typeof b.reference !== "string" || !b.reference || b.reference.length > 255) return invalid(res, "reference", "Must be less than or equal to 255 characters length");
  if (typeof b.description !== "string" || !b.description || b.description.length > 255) return invalid(res, "description", "Must be less than or equal to 255 characters length");
  try {
    new URL(b.return_url);
  } catch {
    return invalid(res, "return_url", "Must be a valid URL format");
  }
  if (b.metadata && Object.keys(b.metadata).length > 10) return invalid(res, "metadata", "Cannot have more than 10 key-value pairs");
  const p = {
    payment_id: id(), token: randomUUID(), amount: b.amount, reference: b.reference, description: b.description,
    return_url: b.return_url, email: b.email, language: b.language === "cy" ? "cy" : "en", metadata: b.metadata,
    prefilled: b.prefilled_cardholder_details ?? {}, created_date: new Date().toISOString(),
    state: { status: "created", finished: false },
  };
  payments.set(p.payment_id, p);
  tokens.set(p.token, p.payment_id);
  res.status(201).location(`${BASE}/v1/payments/${p.payment_id}`).json(view(p));
});
api.get("/v1/payments/:id", (req, res) => {
  const p = payments.get(req.params.id);
  return p ? res.json(view(p)) : res.status(404).json({ code: "P0200", description: "Not found" });
});
api.post("/v1/payments/:id/cancel", async (req, res) => {
  const p = payments.get(req.params.id);
  if (!p) return res.status(404).json({ code: "P0500", description: "Not found" });
  if (p.state.finished) return res.status(400).json({ code: "P0501", description: "Cancellation of payment failed" });
  await finish(p, "cancelled", "P0040");
  res.status(204).end();
});
app.use((req, res, next) => (req.path.startsWith("/v1/") ? api(req, res, next) : next()));

// Test control: make a payment time out, as Pay does after 90 minutes (by Pay's ID, or the card page token).
app.post(["/_stub/payments/:id/expire", "/_stub/secure/:token/expire"], async (req, res) => {
  const p = payments.get(req.params.id ?? tokens.get(req.params.token));
  if (!p || p.state.finished) return res.status(404).end();
  await finish(p, "failed", "P0020");
  res.status(204).end();
});
app.get("/healthz", (_req, res) => res.json({ status: "ok", payments: payments.size }));

// --- Card page (the stand-in for Pay's hosted pages) ----------------------------------------
const page = (title, body, lang = "en") => `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} - Payment stand-in</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#f4f4f6;color:#222}header{background:#5b2a86;color:#fff;padding:12px 20px}
main{max-width:560px;margin:24px auto;background:#fff;padding:24px 28px;border-radius:6px}label{display:block;font-weight:600;margin:16px 0 4px}
input{font:inherit;padding:8px;border:1px solid #888;border-radius:4px;width:100%;box-sizing:border-box}.row{display:flex;gap:12px}.row>div{flex:1}
button{font:inherit;background:#5b2a86;color:#fff;border:0;border-radius:4px;padding:10px 16px;margin:20px 12px 0 0;cursor:pointer}
.note{background:#fff6d6;padding:10px 12px;border-radius:4px;font-size:14px}.err{color:#b00020;font-weight:600}dl{display:grid;grid-template-columns:auto 1fr;gap:6px 16px}dt{font-weight:600}</style></head>
<body><header><strong>Payment stand-in</strong> · local test double for GOV.UK Pay, no real payments</header><main>${body}</main></body></html>`;

app.use(express.urlencoded({ extended: false, limit: "8kb" }));
const byToken = (req, res) => {
  const p = payments.get(tokens.get(req.params.token));
  if (!p) {
    res.status(404).send(page("Link expired", "<h1>This payment link has expired or been used</h1>"));
    return undefined;
  }
  return p;
};
const pounds = (pence) => `£${(pence / 100).toFixed(2)}`;

app.get("/secure/:token", (req, res) => {
  const p = byToken(req, res);
  if (!p) return;
  if (p.state.status === "created") p.state = { status: "started", finished: false };
  res.send(cardForm(p));
});
function cardForm(p, error) {
  return page(
    "Enter card details",
    `<h1 id="stub-heading">Enter card details</h1>
     <dl><dt>Payment for</dt><dd id="stub-description">${esc(p.description)}</dd><dt>Total amount</dt><dd id="stub-amount">${esc(pounds(p.amount))}</dd><dt>Language</dt><dd id="stub-language">${esc(p.language)}</dd></dl>
     ${error ? `<p class="err" id="stub-error">${esc(error)}</p>` : ""}
     <form method="post" action="/secure/${esc(p.token)}">
       <label for="card-no">Card number</label><input id="card-no" name="cardNo" inputmode="numeric" autocomplete="off">
       <div class="row"><div><label for="expiry">Expiry (MM/YY)</label><input id="expiry" name="expiry" value="12/30"></div>
         <div><label for="cvc">Security code</label><input id="cvc" name="cvc" value="123"></div></div>
       <label for="cardholder-name">Name on card</label><input id="cardholder-name" name="cardholderName" value="${esc(p.prefilled.cardholder_name ?? "")}">
       <label for="email">Email</label><input id="email" name="email" value="${esc(p.email ?? "")}">
       <button type="submit" id="submit-card-details">Continue</button>
     </form>
     <form method="post" action="/secure/${esc(p.token)}/cancel"><button type="submit" id="cancel-payment" style="background:#666">Cancel payment</button></form>
     <p class="note">Test cards: 4444333322221111 (succeeds), 4000000000000002 (declined), 4000000000000119 (error).</p>`,
    p.language
  );
}
app.post("/secure/:token", async (req, res) => {
  const p = byToken(req, res);
  if (!p) return;
  const card = CARDS[String(req.body.cardNo ?? "").replace(/\s/g, "")];
  if (!card) return res.status(400).send(cardForm(p, "Enter a valid card number (use one of the test cards)"));
  p.card_details = {
    last_digits_card_number: String(req.body.cardNo).replace(/\s/g, "").slice(-4), card_brand: card.brand,
    cardholder_name: String(req.body.cardholderName ?? ""), expiry_date: String(req.body.expiry ?? ""),
  };
  if (!card.ok) {
    await finish(p, card.status, card.code);
    return res.redirect(303, p.return_url);
  }
  p.state = { status: "submitted", finished: false };
  res.send(
    page(
      "Confirm your payment",
      `<h1>Confirm your payment</h1><dl><dt>Payment for</dt><dd>${esc(p.description)}</dd><dt>Total</dt><dd>${esc(pounds(p.amount))}</dd>
       <dt>Card</dt><dd>${esc(card.brand)} ending ${esc(p.card_details.last_digits_card_number)}</dd><dt>Name on card</dt><dd id="stub-confirm-name">${esc(p.card_details.cardholder_name)}</dd></dl>
       <form method="post" action="/secure/${esc(p.token)}/confirm"><button type="submit" id="confirm">Confirm payment</button></form>
       <form method="post" action="/secure/${esc(p.token)}/cancel"><button type="submit" id="cancel-payment" style="background:#666">Cancel payment</button></form>`,
      p.language
    )
  );
});
app.post("/secure/:token/confirm", async (req, res) => {
  const p = byToken(req, res);
  if (!p) return;
  await finish(p, "success");
  res.redirect(303, p.return_url);
});
app.post("/secure/:token/cancel", async (req, res) => {
  const p = byToken(req, res);
  if (!p) return;
  await finish(p, "failed", "P0030");
  res.redirect(303, p.return_url);
});

app.listen(PORT, "0.0.0.0", () => console.log(`Payment stand-in (GOV.UK Pay test double) on ${BASE}`));
