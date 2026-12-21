# Setting up GOV.UK One Login

A step-by-step guide for running One Login as an experiment: decisions, setup, the code each requirement needs, and who we depend on.

> [!TIP]
> **The short version:** the full integration (sign in, identity proving, sign out) is built and tested against the official simulator. Our integration client, **assent**, is registered with real One Login, and our client ID and key are verified against it. **Next: the first real sign-in, from a laptop** (see [Phase 2](#phase-2-integration-environment)).

**Also available as a [team page](https://claude.ai/artifact/Bp7sX7cp2DqQZqChCaps7w)** (private until shared; ask the owner for access).

<details>
<summary><b>Contents</b></summary>

1. [The route: three environments](#the-route-three-environments)
2. [How it works](#how-it-works)
3. [Phase 0: decisions to make before writing code](#phase-0-decisions-to-make-before-writing-code)
4. [Phase 1: run it locally](#phase-1-run-it-locally)
5. [What the code must do, step by step](#what-the-code-must-do-step-by-step)
6. [Gotchas we hit while building it](#gotchas-we-hit-while-building-it)
7. [Phase 2: integration environment](#phase-2-integration-environment)
8. [Phase 3: production](#phase-3-production)
9. [Who we depend on](#who-we-depend-on)
10. [Running it as an experiment](#running-it-as-an-experiment)
11. [Sources](#sources)

</details>

---

## The route: three environments

```mermaid
flowchart LR
    S["<b>1. Simulator</b><br/>localhost:3000<br/>Docker or Node"]
    I["<b>2. Integration</b><br/>oidc.integration.account.gov.uk"]
    P["<b>3. Production</b><br/>oidc.account.gov.uk"]
    S -- "Gate: admin tool registration<br/>(government email + UK mobile)" --> I
    I -- "Gate: Engagement Manager ≥ 6 weeks<br/>production config ≥ 10 days (Wednesday migrations)" --> P
    classDef ready fill:#0a7a4a,stroke:#0a7a4a,color:#fff
    classDef progress fill:#0b1f4b,stroke:#e8a400,stroke-width:3px,color:#fff
    classDef gated fill:#0b1f4b,stroke:#c40f52,stroke-width:3px,color:#fff
    class S ready
    class I progress
    class P gated
```

| | Environment | What it is | Gate | Status |
|---|---|---|---|---|
| 🟢 | **Simulator** | Fake One Login with configurable users, responses and error injection | None | **Ready now.** The experiment runs here. |
| 🟡 | **Integration** | Real One Login test environment with real sign-in screens | Admin tool registration (government email + UK mobile). P2 test identities come from the One Login team. | **Registered as "assent"; client ID and key verified.** First real sign-in still to do. |
| 🔴 | **Production** | Live | Engagement Manager ≥ 6 weeks ahead; production config ≥ 10 days ahead (migrations only run on Wednesdays, so anything needing a fix slips a week); each identity claim approved separately; changes via Live Service Hub | Out of scope |

---

## How it works

One Login is an **OpenID Connect provider** and our service is the relying party. Users sign in on One Login, come back with a one-time code, and we swap it for tokens server to server.

```mermaid
sequenceDiagram
    autonumber
    actor U as User's browser
    participant RP as Our service
    participant OL as One Login
    participant DID as Identity DID doc

    U->>RP: GET /sign-in
    RP-->>U: 302 to /authorize (vtr, state, nonce, claims)
    U->>OL: /authorize
    Note over U,OL: User signs in, optionally proves identity
    OL-->>U: 302 to our callback (code, state)
    U->>RP: GET /oidc/authorization-code/callback
    RP->>OL: POST /token (private_key_jwt client assertion)
    OL-->>RP: id_token (ES256) + access_token
    RP->>OL: GET /userinfo (Bearer)
    OL-->>RP: email, [coreIdentityJWT, address, returnCode]
    RP->>DID: GET /.well-known/did.json
    DID-->>RP: identity signing keys
    Note over RP: Verify coreIdentityJWT, map sub to our own user ID
```

### Two things specific to One Login

> [!NOTE]
> **Vectors of trust.** `vtr` sets sign-in strength: `Cl` (password) or `Cl.Cm` (password and 2FA). Add `P1` or `P2` for identity confidence, for example `["Cl.Cm.P2"]`.
> The ID token's `vot` only ever holds the credential part. The identity level is inside the core identity JWT.

> [!NOTE]
> **Identity is a separate signed JWT.** Its signing keys are published in a **DID document**, not the usual JWKS. Split the `kid` into controller and key ID, check the controller matches the document, find the key in `assertionMethod`, then verify ES256, `iss`, `aud`, `sub` and `exp`.

---

## Phase 0: decisions to make before writing code

These are product and architecture decisions. Record them; they become the client configuration.

| Decision | Options in the docs | Experiment default |
|---|---|---|
| **Level of authentication** | `Cl` (password only, only if you hold no personal data) or `Cl.Cm` (password and 2FA by SMS or authenticator app) | `Cl.Cm` |
| **Identity confidence** | `P0` none, `P1` low, `P2` medium (the most common) | `P0` for sign-in, `P2` for the identity journey |
| **User attributes** | Scopes `openid` (mandatory), `email`, `phone`. Identity claims via userinfo: `coreIdentityJWT`, `address`, `passport`, `drivingPermit`, `returnCode` | `openid email` plus `coreIdentityJWT`, `address`, `returnCode`. `phone` dropped: no user need. `passport` and `drivingPermit` proposed for caseworkers. Every claim needs a "why it's essential" case for production approval |
| **Token auth method** | `private_key_jwt`, or `client_secret_post` only by exception for third-party platforms | `private_key_jwt` |
| **Sector identifier** | Sets the pairwise `sub`; services sharing one see the same `sub` for a user | **Use an HMLR sector ID**, set in the admin tool, so HMLR's different client IDs see the same person as the same person (One Login's advice, December 2026). Decide before production: changing it later changes every user's `sub` |
| **Public key sharing** | Static key (fine for testing) or a JWKS URL (strongly recommended for production) | Static key locally and in integration |
| **Clients per environment** | One client ID per environment | One each |
| **Who owns the config** | Tied to the admin-tool user who created it and **cannot be transferred** | A long-lived team member, not a contractor |

> [!TIP]
> **On identity:** the docs recommend two separate requests: sign in first (`Cl.Cm`), then a second request for identity (`Cl.Cm.P2`). More users complete account creation, you can see who failed identity checks, and returning in-person users are easier to support. The experiment app follows this pattern.

---

## Phase 1: run it locally

Needs Node 22.11+, git and openssl. Docker is optional; the start script builds the simulator from source if Docker is missing.

```bash
git clone https://github.com/digipete/govuk-one-login-experiment
cd govuk-one-login-experiment
npm install
npm run keys        # RSA 2048 key pair in ./keys (git-ignored)
npm run simulator   # terminal 1, :3000
npm run dev:sim     # terminal 2, :8080, then open http://localhost:8080
```

With both running:

```bash
npm run test:e2e       # sign in, prove identity, sign out (headless Chromium via Playwright)
npm run test:security  # 13 bad-token cases must all be rejected
```

### Simulator controls

| Want to… | Do this |
|---|---|
| See the current config | `curl localhost:3000/config` |
| Choose the user and response by hand on each journey (demos, QA) | `INTERACTIVE_MODE=true npm run simulator` |
| Inject errors at runtime | `POST /config` with `errorConfiguration`, e.g. `{"idTokenErrors":["NONCE_NOT_MATCHING"]}`. This is how the security test works. |

---

## What the code must do, step by step

Each row is a requirement from the docs and where the experiment app meets it.

| Step | What | Docs requirement | In the app |
|---|---|---|---|
| **Discovery** | Load `/.well-known/openid-configuration` once and cache it | Cache it; keep using the cache during a brief outage | [`getOidcConfig`](../src/onelogin.js) |
| **Authorize** | `response_type=code`, `scope`, `client_id`, `redirect_uri`, random `state` and `nonce`, `vtr`, `ui_locales` (`en` or `cy`), plus URL-encoded `claims` for identity | `redirect_uri` must exactly match a registered one. JAR and PKCE are optional | [`buildAuthorizeUrl`](../src/onelogin.js) |
| **Token** | Client assertion with `iss` = `sub` = client ID, `aud`, unique `jti`, `exp` ~5 min, `iat`. Always send a User-Agent | A missing User-Agent gets a **403** | [`handleCallback`](../src/onelogin.js) |
| **ID token** | Signature against `jwks_uri` by `kid` with matching `alg`; `iss`, `aud`, `exp`, `nonce`; `vot` equals the requested credential level | **All checks are mandatory** | [`handleCallback`](../src/onelogin.js) |
| **Userinfo** | Bearer access token (~180 s); `sub` must match the ID token | Never use `sub` or email as your primary key; map `sub` to your own user ID | [`handleCallback`](../src/onelogin.js), [`linkUser`](../src/server.js) |
| **Core identity** | Verify via the DID document; refresh it once if the `kid` is unknown | An unknown `kid` means **do not trust** the JWT | [`identity.js`](../src/identity.js) |
| **Logout** | Destroy our session, then send the browser to `/logout` with `id_token_hint`, `post_logout_redirect_uri` and `state` | Required: the One Login session cookie survives closing the browser | [`/sign-out`](../src/server.js) |
| **Session** | Regenerate the session ID on sign-in; lifetime one hour or less | One Login sessions last one hour | [`server.js`](../src/server.js) |

---

## Gotchas we hit while building it

> [!CAUTION]
> **The library skips the ID token signature check.** `openid-client` v6 doesn't verify signatures on ID tokens fetched straight from `/token`. OIDC Core allows this; One Login's docs say you **must** verify. Our security test caught an invalidly signed token being accepted until we added an explicit JWKS check. **Check this in whatever library or platform you choose.**

> [!WARNING]
> **An empty `returnCode` means success.** On a successful identity check, `returnCode` is present but empty (`[]`). Only a non-empty list means identity wasn't proven. A plain "is it present?" check reports every success as a failure.

> [!NOTE]
> - **ID tokens are ES256 by default.** Many libraries assume RS256. Configure ES256, or ask for RS256 in the client config.
> - **`vtr` is JSON inside a query string.** Send `vtr=["Cl.Cm"]`, URL-encoded.
> - **`vot` never shows identity level.** Even on an identity journey the ID token says `Cl.Cm`. `P2` is inside the core identity JWT.

<details>
<summary><b>Security test results</b> (13 of 13 bad tokens rejected)</summary>

| Token | Injected error | Rejected with |
|---|---|---|
| ID token | `INVALID_SIGNATURE` | signature verification failed |
| ID token | `NONCE_NOT_MATCHING` | unexpected JWT claim value |
| ID token | `INVALID_AUD` | unexpected JWT claim value |
| ID token | `INVALID_ISS` | unexpected JWT claim value |
| ID token | `TOKEN_EXPIRED` | JWT timestamp claim failed validation |
| ID token | `INCORRECT_VOT` | `vot` "Cl" does not match requested "Cl.Cm" |
| ID token | `INVALID_ALG_HEADER` | invalid response |
| Core identity | `INVALID_SIGNATURE` | signature verification failed |
| Core identity | `INVALID_AUD` | unexpected "aud" |
| Core identity | `INVALID_ISS` | unexpected "iss" |
| Core identity | `INCORRECT_SUB` | sub does not match ID token sub |
| Core identity | `TOKEN_EXPIRED` | "exp" check failed |
| Core identity | `INVALID_ALG_HEADER` | alg must be ES256, got HS256 |

Run it yourself with `npm run test:security`.

</details>

---

## Phase 2: integration environment

> [!NOTE]
> **Status:** our client **assent** is registered in the admin tool (client ID `Gvm_BfObaUztxJi4DaPnjYtm1Fg`). `npm run check:int` passes against real One Login: discovery, signing keys and identity keys load, and `/token` accepts our signed client assertion. **Still to do:** the first real sign-in from a laptop (steps 4–7), then the identity journey (step 8).

### Steps

1. **Register** (about 5 minutes) in the [One Login admin tool](https://admin.sign-in.service.gov.uk/register/enter-email-address). Needs a government email and a UK mobile. If nobody on the team has one, a civil servant registers for us. ✅ *Done: assent.*
2. **Configure the client** in the admin tool. ✅ *Done for assent with these values:*

   | Setting | Value | Notes |
   |---|---|---|
   | Redirect URL | `http://localhost:8080/oidc/authorization-code/callback` | Replace with the prototype's real URL once it has one |
   | Post-logout URL | `http://localhost:8080/signed-out` | Same |
   | Scopes | `openid`, `email`, `phone` | Ticked on assent. The app now asks for `openid email` only; `phone` can be unticked |
   | Token authentication | `private_key_jwt` | |
   | ID token algorithm | `ES256` | |
   | Public key | Static key | See step 4: it must pair with the private key on the machine that runs the app |

3. **Allow network access** to `oidc.integration.account.gov.uk` and `identity.integration.account.gov.uk` from wherever the app runs. Laptops normally already can; locked-down cloud environments may need them allow-listed. The admin tool itself is only needed by a person in a browser.
4. **Generate the key pair on the machine that will run the app** and register its public key on the client:
   ```bash
   git clone https://github.com/digipete/govuk-one-login-experiment
   cd govuk-one-login-experiment && npm install
   bash scripts/generate-keys.sh integration
   ```
   In the admin tool: **assent → Public key → Change → Static key**, paste the contents of `keys/integration_public_key.pem`, then **Confirm**. The private key never leaves that machine; never send it by chat or email. Registering a new key replaces the old one, so whoever runs the app last must hold the matching private key.
5. **Configure the app:**
   ```bash
   cp .env.integration.example .env.integration
   # set OIDC_CLIENT_ID=Gvm_BfObaUztxJi4DaPnjYtm1Fg  (copy-paste it; don't retype)
   ```
6. **Check the setup before signing in:**
   ```bash
   npm run check:int
   ```
   It should end with *All checks passed*. It also prints an `/authorize` link: open it in your browser. A GOV.UK One Login sign-in page means the client ID, redirect URL and scopes are accepted.
7. **Sign in for real:** `npm run dev:int`, open <http://localhost:8080>, and select *Sign in*. The first time, create a GOV.UK One Login test account with an email you can read (Gmail `+1` aliases work). For automated tests, choose the authenticator app and keep its TOTP secret; see [`onboarding-examples/tools/totp`](https://github.com/govuk-one-login/onboarding-examples/tree/main/tools/totp).
8. **Identity journey:** set *Prove user's identities* to **Yes** on assent and add the `coreIdentityJWT`, `returnCode` and `address` claims, then use *Prove identity* in the app. To show caseworkers which photo ID was used (document number, expiry), also add the `passport` and `drivingPermit` claims on assent and tick them in **Journey settings**.

> [!IMPORTANT]
> You can't complete a P2 identity journey in integration without **fictional test identities and their KBV answers**. Email govuk-one-login@digital.cabinet-office.gov.uk early.

### Troubleshooting: what we hit

| Symptom | Cause | Fix |
|---|---|---|
| `/token` → `invalid_client`, "Client authentication failed" | Client ID retyped with a zero instead of a capital O. This also happens if the registered public key doesn't pair with your private key, or the key change wasn't confirmed. | Copy-paste the client ID from the admin tool. Re-paste the public key and select **Confirm**. `check:int` confirms which. |
| `/authorize` returns an empty **HTTP 202** to scripts and `curl` | One Login puts `/authorize` behind an AWS WAF challenge (`x-amzn-waf-action: challenge`) that only real browsers pass. It says nothing about your config. | Test `/authorize` in a browser. Don't try to script around the challenge. |
| Node `fetch` fails with `ENOTFOUND` behind a corporate proxy | Node's built-in `fetch` ignores `HTTPS_PROXY` | The `dev:int` and `check:int` scripts set `NODE_USE_ENV_PROXY=1` (Node ≥ 22.21) |
| Sign-in fails with `invalid_scope` | App asks for a scope not ticked on the client | Match `OIDC_SCOPES` in `.env.integration` to the admin tool |

> [!NOTE]
> The security test stays simulator-only: the integration environment can't inject errors.

---

## Phase 3: production

Not part of the experiment, but plan for it.

- [ ] Register interest for an **Engagement Manager** at [sign-in.service.gov.uk/register](https://www.sign-in.service.gov.uk/register) **≥ 6 weeks** before go-live.
- [ ] Send them the tested integration client ID and two or more technical contacts. One Login emails a draft JSON config; fill in only the placeholders. Request **≥ 10 days** before private or public beta. Migrations only run on **Wednesdays**, so a config that needs a fix waits for the next Wednesday.
- [ ] Get each identity claim approved for production. Everything works in integration, but production needs a separate approval, and `passport` and `drivingPermit` need an extra one. Agree with the Engagement Manager **why each claim is essential**.
- [ ] Set the HMLR **sector identifier** before go-live.
- [ ] Use a new client ID, `https://oidc.account.gov.uk/` discovery, a **new key pair** and ideally a **JWKS endpoint** (HTTPS, public, answers within 5 seconds, unique `kid`, no IP allowlisting).
- [ ] Call production only from your production environment. After go-live, changes go through the **Live Service Hub**.
- [ ] Add **back-channel logout** and end all of a user's sessions when a notification arrives. *Not in the experiment app: the simulator doesn't send these.*
- [ ] Usual obligations still apply: Service Standard scoping, a DPIA for identity attributes, accessibility.

---

## Who we depend on

Nothing here blocks the local experiment. The two production lead times are the ones to start early.

| What we need | From | Needed for | Lead time | Blocks local? |
|---|---|---|---|---|
| Government email + UK mobile to register | A civil servant on our side or a partner department | Integration | ✅ Done: assent registered | No |
| A stable owner for the client config | A long-lived team member | Integration onwards | Decide up front | No |
| Fictional P2 test identities + KBV answers | GOV.UK One Login team (govuk-one-login@digital.cabinet-office.gov.uk) | Identity journeys in integration | Not stated; **ask early** | No |
| What each `returnCode` means | GOV.UK One Login team (same mailbox; shared on request) | Handling failed identity checks | Not stated | No |
| Sector identifier and user sharing | Our architects and any sibling services. One Login advises an HMLR sector ID | Production | Organisation decision | No |
| A "why essential" case for each claim | Us, agreed with the Engagement Manager | Production | Before the production config | No |
| Content to steer people to their existing One Login | GOV.UK One Login UCD team | Invitation content | Ask early | No |
| Network access to `*.account.gov.uk` | Our platform team | Integration testing | Internal | No |
| Engagement Manager | GOV.UK One Login | Production | **⏱ 6+ weeks** | No |
| Production configuration | GOV.UK One Login | Production | **⏱ 10+ days** | No |
| `client_secret_post` exception (third-party platforms only) | GOV.UK One Login | Any environment | Not stated | No |

---

## Running it as an experiment

| Question | How to answer it |
|---|---|
| **Feasibility** | Can we integrate sign-in, identity and logout within our effort budget? Track actual effort for each phase. |
| **Fit** | Do `P2` and `address` give us what the service needs? Map each field to a user need; don't request anything we won't use. |
| **User journey** | In integration, time account creation and identity proving and walk them with a researcher. Check the Welsh journey (`ui_locales=cy`) if relevant. |
| **Operability** | Test key rotation (simulator: `PUBLISH_NEW_ID_TOKEN_SIGNING_KEYS`, `USE_NEW_ID_TOKEN_SIGNING_KEYS`), a discovery outage and session expiry. |

> [!IMPORTANT]
> **Exit criteria for production planning:** all security tests pass, integration sign-in and P2 journeys work end to end, and every dependency above has a named owner.

---

## Sources

- GOV.UK One Login technical documentation: <https://docs.sign-in.service.gov.uk>, read from the [`govuk-one-login/tech-docs`](https://github.com/govuk-one-login/tech-docs) source at commit `1534b6b` (30 November 2026)
- Official simulator: [`govuk-one-login/simulator`](https://github.com/govuk-one-login/simulator) at `166001d`
- Official examples: [`govuk-one-login/onboarding-examples`](https://github.com/govuk-one-login/onboarding-examples) at `974b0fe`

<sub>The experiment app was tested end to end against the simulator only. The integration environment steps come from the docs and have not been run yet.</sub>
