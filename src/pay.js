// GOV.UK Pay client: the small part of the public API this experiment uses.
// Docs: https://docs.payments.service.gov.uk/
//
//   POST /v1/payments              create a payment; the answer carries _links.next_url
//   GET  /v1/payments/{id}         the payment's state (never trust the return_url alone)
//   POST /v1/payments/{id}/cancel  cancel one that has not finished
//
// Locally and in CI, PAY_API_URL points at scripts/pay-stub.mjs, which answers the same way.
// With a test API key from the GOV.UK Pay admin tool it points at the real public API, which
// takes test cards only. Payments are switched off when PAY_API_URL is not set.
import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "./config.js";
import { log } from "./log.js";

export const payEnabled = () => Boolean(config.pay);

// Pay's own states. `finished` is true for success, failed, cancelled and error.
export const PAY_STATUS = {
  created: "Not started",
  started: "In progress",
  submitted: "In progress",
  capturable: "Awaiting capture",
  success: "Paid",
  failed: "Failed",
  cancelled: "Cancelled",
  error: "Error",
};

// Why a payment failed (state.code). Docs: "API reference: payment status lifecycle".
export const FAILURE = {
  P0010: "declined",   // card rejected
  P0020: "expired",    // 90 minutes passed without paying
  P0030: "cancelled",  // the person chose Cancel payment on Pay's pages
  P0040: "cancelled",  // we cancelled it (POST /cancel)
  P0050: "error",      // Pay or the card provider had a problem
};

class PayError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.payStatus = status;
    this.body = body;
  }
}

async function call(method, path, body) {
  const { apiUrl, apiKey } = config.pay;
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: "application/json",
      "user-agent": config.userAgent,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    // Pay's errors carry { code, description } (P0102 invalid attribute, P0900 too many requests...).
    log("warn", "GOV.UK Pay request failed", { method, path: path.replace(/[^/]{20,}/g, ":id"), status: res.status, code: json?.code, field: json?.field });
    throw new PayError(`GOV.UK Pay returned ${res.status}${json?.code ? ` (${json.code})` : ""}`, res.status, json);
  }
  return json;
}

// amount is in pence. reference and description are shown to the person and in Pay's admin tool.
// return_url must be https on a live account; the real API accepts http only for test accounts.
export async function createPayment({ amount, reference, description, returnUrl, email, cardholderName, language, metadata }) {
  if (!Number.isInteger(amount) || amount < 1 || amount > 10_000_000) throw new Error("amount must be whole pence between 1 and 10000000");
  return call("POST", "/v1/payments", {
    amount,
    reference,
    description,
    return_url: returnUrl,
    language: language === "cy" ? "cy" : "en",
    ...(email ? { email } : {}),
    ...(cardholderName ? { prefilled_cardholder_details: { cardholder_name: cardholderName } } : {}),
    // Up to 10 keys, values up to 100 characters. Shown on Pay's transaction page and in reports.
    ...(metadata ? { metadata } : {}),
  });
}

export const getPayment = (paymentId) => call("GET", `/v1/payments/${encodeURIComponent(paymentId)}`);
export const cancelPayment = (paymentId) => call("POST", `/v1/payments/${encodeURIComponent(paymentId)}/cancel`);

// Webhooks: Pay signs the raw body with the endpoint's signing secret (HMAC SHA-256, hex) and
// sends it in the Pay-Signature header. Docs: "Webhooks: check a webhook message is from GOV.UK Pay".
export function verifyWebhookSignature(rawBody, signature) {
  const secret = config.pay?.webhookSecret;
  if (!secret || typeof signature !== "string" || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
