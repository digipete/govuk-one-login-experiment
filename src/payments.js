// Payments: what we asked GOV.UK Pay to take, and what Pay says happened.
//
//   payment#<paymentId>      -> { paymentId, returnId, userId, applicationRef, feeId, amount, reference,
//                                 description, status, finished, failureCode, createdAt, updatedAt, history[] }
//   payreturn#<returnId>     -> { paymentId }   the id in our return_url (never Pay's own id)
//   userpayments#<userId>    -> [paymentId...]  newest first
//   apppayments#<REF>        -> { paymentId: summary }  for staff and HMLR's systems
//
// Payments keep their own records. They read the identity side's records (who is signed in,
// their confirmed name, which applications they're on) and never write to them.
//
// The amount always comes from FEES on the server, never from the form.
// The status only ever comes from Pay (GET /v1/payments/{id} or a signed webhook),
// never from the person arriving at the return URL.
import { randomBytes } from "node:crypto";
import { kv } from "./store.js";
import { FAILURE, PAY_STATUS } from "./pay.js";

// Example fees for the experiment. They are not HM Land Registry's real fees.
export const FEES = {
  "official-copy": { label: "Official copy of a register", amount: 700, hint: "Example fee. Anyone signed in can pay it" },
  "search": { label: "Official search of a whole title", amount: 300, hint: "Example fee. Anyone signed in can pay it" },
  "application": { label: "Application fee", amount: 2000, hint: "Example fee. Needs a confirmed identity, so we know who the applicant is" },
};

export const pounds = (pence) =>
  `£${(pence / 100).toLocaleString("en-GB", { minimumFractionDigits: pence % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

const RETURN_TTL = 7 * 24 * 60 * 60; // a payment link lasts 90 minutes; the return id a week, for late returns
const key = (id) => `payment#${id}`;

export const newReturnId = () => randomBytes(18).toString("base64url");
export const getPayment = (paymentId) => kv.get(key(paymentId));
export async function paymentForReturn(returnId) {
  if (typeof returnId !== "string" || !/^[\w-]{24}$/.test(returnId)) return undefined;
  const link = await kv.get(`payreturn#${returnId}`);
  return link ? getPayment(link.paymentId) : undefined;
}

// Our own reference, shown on Pay's pages and in its reports. Pay allows up to 255 characters.
export const paymentReference = (applicationRef, returnId) =>
  `${applicationRef ?? "ASSENT"}-${returnId.slice(0, 6).toUpperCase().replace(/[^A-Z0-9]/g, "X")}`;

function summaryOf(p) {
  return {
    paymentId: p.paymentId, reference: p.reference, feeId: p.feeId, description: p.description, amount: p.amount,
    userId: p.userId, status: p.status, finished: p.finished, failureCode: p.failureCode ?? null,
    createdAt: p.createdAt, updatedAt: p.updatedAt,
  };
}

export async function recordPayment({ payment, returnId, userId, applicationRef, feeId, description }) {
  const now = new Date().toISOString();
  const record = {
    paymentId: payment.payment_id,
    returnId,
    userId,
    applicationRef: applicationRef ?? null,
    feeId,
    amount: payment.amount,
    reference: payment.reference,
    description,
    status: payment.state?.status ?? "created",
    finished: Boolean(payment.state?.finished),
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, status: payment.state?.status ?? "created", source: "create" }],
  };
  await kv.put(key(record.paymentId), record);
  await kv.put(`payreturn#${returnId}`, { paymentId: record.paymentId }, RETURN_TTL);
  await kv.update(`userpayments#${userId}`, (list) => [record.paymentId, ...(list ?? [])].slice(0, 50));
  if (applicationRef) await linkToApplication(applicationRef, record);
  return record;
}

async function linkToApplication(ref, record) {
  await kv.update(`apppayments#${ref}`, (list) => ({ ...(list ?? {}), [record.paymentId]: summaryOf(record) }));
}

// Payments for one application, newest first.
export async function paymentsForApplication(ref) {
  return Object.values((await kv.get(`apppayments#${ref}`)) ?? {}).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// Apply a state from Pay. A finished payment never changes again (Pay's states are final),
// so an old webhook arriving late can't undo a success.
export async function applyState(paymentId, state, source) {
  const existing = await getPayment(paymentId);
  if (!existing || !state?.status || !(state.status in PAY_STATUS)) return existing;
  let changed = false;
  const record = await kv.update(key(paymentId), (p) => {
    if (p.finished || p.status === state.status) return p;
    changed = true;
    const at = new Date().toISOString();
    return {
      ...p,
      status: state.status,
      finished: Boolean(state.finished),
      failureCode: state.code ?? null,
      updatedAt: at,
      history: [...p.history, { at, status: state.status, code: state.code ?? null, source }].slice(-20),
    };
  });
  if (changed && record?.applicationRef) await linkToApplication(record.applicationRef, record);
  return record;
}

export async function paymentsFor(userId) {
  const ids = (await kv.get(`userpayments#${userId}`)) ?? [];
  return (await Promise.all(ids.map(getPayment))).filter(Boolean);
}

// What the person and staff are told, in plain words.
export function outcome(p) {
  if (p.status === "success") return { kind: "paid", text: "Paid" };
  if (!p.finished) return { kind: "pending", text: PAY_STATUS[p.status] ?? "In progress" };
  const reason = FAILURE[p.failureCode] ?? p.status;
  return {
    kind: reason,
    text: { declined: "Card declined", expired: "Timed out", cancelled: "Cancelled", error: "Payment error" }[reason] ?? "Not paid",
  };
}
