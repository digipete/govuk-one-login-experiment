# Pay a fee: GOV.UK One Login with GOV.UK Pay

A first experiment joining the two: a person signs in with GOV.UK One Login, fills in a short form, and pays with [GOV.UK Pay](https://www.payments.service.gov.uk/). The payment is recorded against the person and, if they choose, against one of their applications, so staff see it on the operational screens and HMLR's systems get it from the back-office API.

**It is separate from the identity journey.** It adds its own pages, staff screen, API endpoint and records, and changes none of the identity side's: the start page, account, identity proving, operational screens and the existing back-office API respond exactly as before. It only *reads* what the identity side knows (who is signed in, their confirmed name, which applications they were invited to). The automated test checks this, and the identity test suites pass with payments switched on and off.

It runs locally and in CI against a **stand-in for GOV.UK Pay** (`scripts/pay-stub.mjs`), the same way the One Login side runs against the simulator. Switching to a real GOV.UK Pay **test** account is a change to the env file (below).

## The journey

| Step | Page | What happens |
|---|---|---|
| 1 | `/payments` → **Pay a fee** | Signed in with One Login (Cl.Cm). Lists the person's payments. |
| 2 | `/pay` | Choose what to pay for, which application it's for, and check the name and email. |
| 3 | `/pay/check` | Check your answers, then **Continue to payment**. |
| 4 | GOV.UK Pay's pages | Card details. Name and email are already filled in. |
| 5 | `/pay/return/<id>` | Pay sends the person back. We ask Pay what happened; we never take the return as proof. |
| 6 | `/pay/done/<id>` | Payment received, or declined, cancelled, timed out, or an error, each with what to do next. |

Staff find payments by application reference at `/operational/payments`. HMLR's systems use `GET /internal/v1/payments?application=<REF>` (IAM-signed, like the rest of `/internal`). The identity pages don't link to payments yet: adding a link would be the first change to them, so it's left as a decision.

## What One Login gives the payment

| From One Login | Used for |
|---|---|
| `sub`, mapped to our own user ID | Who paid. Payments are keyed on our user ID, never on `sub` or Pay's IDs |
| `email` scope | Prefilled; GOV.UK Pay sends its confirmation email there |
| Confirmed identity (P2), `coreIdentityJWT` | The verified name, used as the receipt name and prefilled as the cardholder name. It can't be edited on our form (it's what One Login confirmed), but can be changed on the card page, because someone else's card may be used |
| Applications they were invited to | The list of applications the payment can be linked to. People can't type a reference |
| Journey settings language (`ui_locales=cy`) | `language: "cy"` to Pay, so its pages are in Welsh |

The **application fee** needs a confirmed identity before it can be paid; the other example fees only need a sign-in. That shows both patterns ("identity first, then pay" and "just pay"), and the rule is checked on the server, not only by disabling the option.

## What we send to GOV.UK Pay

`POST /v1/payments` with:

- `amount` in pence, **always from the fee table on the server** (`src/payments.js`), never from the form
- `reference`: our reference, the application reference plus a short suffix (for example `ASN-4821-KQ-7SX3PD`), or `ASSENT-…` when it isn't for an application
- `description`: the fee, and the application
- `return_url`: `<BASE_URL>/pay/return/<random id>`. The id is 144 random bits, held by us, and is not Pay's payment ID
- `email`, `prefilled_cardholder_details.cardholder_name`, `language`
- `metadata`: our user ID, the fee and the application. No names, emails or One Login identifiers go into metadata, because it shows in Pay's admin tool and reports

## How we know a payment worked

GOV.UK Pay's guidance is to check the payment's status yourself. We do it three ways, and all three call `GET /v1/payments/{id}`:

1. **On return**: when the person comes back to the `return_url`.
2. **On the Your payments page**: for any payment not yet finished, because people close the tab.
3. **Webhooks** (`POST /webhooks/govuk-pay`): checked against the `Pay-Signature` header (HMAC SHA-256 of the body with the webhook signing secret). We then ask Pay for the status rather than trust the body. Unsigned or wrongly signed messages get `401`. Unknown payments get `200`, so Pay stops retrying.

A finished payment's status never changes again in our records, so a late or replayed webhook can't turn a success into a failure.

The return and outcome pages work **without our session**, because Pay's 90-minute payment window is longer than our 1-hour session. They only show the reference, the fee and the amount: never the name or email.

## Failure states

| Pay state | `code` | We show |
|---|---|---|
| `success` | | Payment received |
| `failed` | `P0010` | Your payment was declined, try again |
| `failed` | `P0020` | Your payment timed out (90 minutes) |
| `failed` | `P0030` | You cancelled your payment |
| `cancelled` | `P0040` | You cancelled your payment (cancelled from Your payments; we call `POST /v1/payments/{id}/cancel`) |
| `error` | `P0050` | Sorry, there is a problem with the payment service |
| `created`, `started`, `submitted` | | Your payment is not finished, check again |

If `POST /v1/payments` fails, the person sees the problem page; the Pay error code is under Technical details for testers.

## Run it locally

```bash
npm run simulator     # terminal 1 - One Login simulator, :3000
npm run pay-stub      # terminal 2 - GOV.UK Pay stand-in, :3001
npm run dev:sim       # terminal 3 - the app, :8080
npm run test:payments # identity pages unchanged, form, prefill, check answers, paid, declined, cancelled, timed out,
                      # staff and API views, the shared return link, and webhook signatures
```

Test cards on the stand-in are GOV.UK Pay's: `4444333322221111` succeeds, `4000000000000002` is declined, `4000000000000119` is an error. The stand-in signs and sends webhooks to the app, like Pay does.

The stand-in is a test double, not a copy of GOV.UK Pay: it answers the four API calls we use in the same shape, and has a plain card page.

## Use a real GOV.UK Pay test account

1. Create a test account at [selfservice.payments.service.gov.uk](https://selfservice.payments.service.gov.uk). It needs a public sector email address. A test account takes test cards only, and never moves money.
2. In the Pay admin tool, create a **test API key**.
3. In `.env.integration` (git-ignored):
   ```
   PAY_API_URL=https://publicapi.payments.service.gov.uk
   PAY_API_KEY=api_test_...
   ```
   The app refuses an `api_live_` key. Any Pay setting that's wrong switches payments off (and logs why) rather than stopping the app, so the identity journey is never affected.
4. Optional: in the admin tool, add a webhook for the payment events you want (for example a payment succeeding or being captured) pointing at `<BASE_URL>/webhooks/govuk-pay` (Pay needs a public https address, so the AWS URL rather than localhost; the app doesn't depend on which events, because it always asks Pay for the status), and set `PAY_WEBHOOK_SECRET` to its signing secret.
5. Run `npm run dev:int` and pay with Pay's [test cards](https://docs.payments.service.gov.uk/testing_govuk_pay/#mock-card-numbers-for-testing-purposes).

On AWS the same settings would come from Secrets Manager (`PAY_API_KEY_SECRET_ARN`, `PAY_WEBHOOK_SECRET_ARN`, already read by `src/config.js`); the Terraform for them is not written yet. Until `PAY_API_URL` is set, payments are switched off and `/pay` answers 404.

## Code

| Path | What it does |
|---|---|
| `src/pay.js` | GOV.UK Pay API client (create, get, cancel) and webhook signature check |
| `src/payments.js` | Example fees, payment records, linking to the person and the application, plain-English outcomes |
| `src/payment-routes.js` | The form, check answers, return, outcome, cancel, Your payments, the staff screen, the back-office endpoint and the webhook |
| `scripts/pay-stub.mjs` | The GOV.UK Pay stand-in for local development and CI |
| `test/payments.mjs` | Browser test of the whole journey |

## How it stays separate

| Identity side | Payments |
|---|---|
| `service.js`, `operational.js`, `applications.js`, `internal-api.js`, and the rest of `src/` | Unchanged |
| Records `user#`, `application#`, `identity#`, … | Read only. Payments use their own `payment#`, `payreturn#`, `userpayments#`, `apppayments#` |
| Routes | Payment routes are added after every identity route, on their own paths |
| Content Security Policy | Unchanged everywhere except `/pay/check`, whose form leads to Pay's pages |
| Start-up | A wrong or missing Pay setting switches payments off and logs why; it never stops the app |
| `server.js` | Adds three `app.use` lines and an import, nothing else |

## Still to decide or build

- **Where to link from.** The identity pages don't mention payments. Linking from the account or confirmation page is a one-line change, but it is a change to the identity journey, so it's yours to decide.

- **Which fees, and when.** The fees are examples. Does HMLR want payment before identity, after it, or only once everyone on an application is confirmed? Who pays when there are several people on one application?
- **Refunds.** Pay supports `POST /v1/payments/{id}/refunds`; staff would need a screen and a permission for it.
- **Reconciliation.** Pay's reference and our reference need to match HMLR's finance systems. Pay's reports can be filtered by `reference` and `metadata`.
- **Webhooks on AWS**, and the Terraform for the Pay secrets.
- **Accessibility and Welsh.** Pay's pages are accessible and translated; our own pages are English only.
- **Corporate cards and surcharges**, **delayed capture** (take the money only when the application is accepted), and **MOTO** (staff taking payments over the phone) are all Pay options worth looking at.
