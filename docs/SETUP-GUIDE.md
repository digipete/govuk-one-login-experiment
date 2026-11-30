# Setting up GOV.UK One Login: step-by-step guide for our experiment

*Based on the GOV.UK One Login technical documentation (source repo `govuk-one-login/tech-docs` @ `1534b6b`, 30 Nov 2026), the official simulator (`govuk-one-login/simulator` @ `166001d`) and `govuk-one-login/onboarding-examples` (@ `974b0fe`). Published docs: https://docs.sign-in.service.gov.uk*

*Team page version of this guide: https://claude.ai/artifact/Bp7sX7cp2DqQZqChCaps7w (shared on request).*

---

## 1. What One Login is, in one paragraph

GOV.UK One Login is an **OpenID Connect (OIDC) provider**. Our service is the *relying party*. We redirect users to One Login, they sign in (and optionally prove their identity), One Login redirects back with a one-time code, and we exchange that code for tokens server-to-server. Two things are specific to One Login:

- **Vectors of Trust (`vtr`)** say how strong the sign-in must be (`Cl` or `Cl.Cm`) and, optionally, how confident the identity must be (`P1`/`P2`).
- **Identity results come back as a separately signed JWT** (`coreIdentityJWT`) whose keys are published in a **DID document**, not the usual JWKS.

```
Browser ──▶ our /sign-in ──302──▶ One Login /authorize (vtr, state, nonce, claims)
        ◀── 302 /callback?code&state ◀── user signs in / proves identity
our server ──POST /token (private_key_jwt client_assertion)──▶ One Login
           ◀── id_token (ES256) + access_token
our server ──GET /userinfo (Bearer)──▶ email, phone, [coreIdentityJWT, address, returnCode]
our server ──verify coreIdentityJWT with key from /.well-known/did.json
```

## 2. The three environments (and who gates each one)

| Environment | What it is | Who can use it | Gate |
|---|---|---|---|
| **Simulator** (local, Docker or Node) | Fake One Login with configurable users, responses and **error injection** | Anyone, no sign-up | None. **This is where our experiment runs today.** |
| **Integration** (`oidc.integration.account.gov.uk`) | Real One Login test environment with real sign-in screens | Teams registered in the self-service admin tool | Government email + UK mobile. Test identities for P2 come from the One Login team. |
| **Production** (`oidc.account.gov.uk`) | Live | Onboarded services only | Engagement Manager (≥6 weeks), production config (≥10 days), Live Service Hub for changes |

---

## 3. Phase 0: decisions to make before writing code

These are product and architecture decisions. Record them; they become your client configuration.

| # | Decision | Options (from the docs) | Our experiment default |
|---|---|---|---|
| 0.1 | **Level of authentication** | `Cl` (password only, only if you hold no personal data) or `Cl.Cm` (password + 2FA: SMS or authenticator app) | `Cl.Cm` |
| 0.2 | **Level of identity confidence** | `P0` (none), `P1` (low), `P2` (medium, the most common) | `P0` for sign-in, `P2` for the identity journey |
| 0.3 | **User attributes** | Scopes `openid` (mandatory), `email`, `phone`. Identity claims (userinfo only): `coreIdentityJWT`, `address`, `passport`, `drivingPermit`, `returnCode` | `openid email phone` + `coreIdentityJWT`, `address`, `returnCode` |
| 0.4 | **Token auth method** | `private_key_jwt` (default, use this) or `client_secret_post` (only by exception for third-party platforms that can't do it) | `private_key_jwt` |
| 0.5 | **Sector identifier** | Determines the pairwise `sub`. Services sharing a sector identifier see the same `sub` for a user. | Only matters if multiple services must share users. Decide before production. |
| 0.6 | **Public key sharing** | Static key (fine for testing) or a **JWKS URL** (strongly recommended for production: rotation without config changes) | Static key locally and in integration |
| 0.7 | **Client per environment** | The docs say one client ID per environment (dev, staging, integration, prod...) | One per environment |
| 0.8 | **Who owns the client config** | Configs are tied to the admin-tool user who created them and **cannot be transferred** | Use a long-lived team member's account, not a contractor's |

> **Product note on 0.2:** the docs recommend **two separate requests**: sign in first (`Cl.Cm`), then a second request for identity (`Cl.Cm.P2`). This improves account-creation completion, lets you track who failed identity checks, and supports users returning from in-person checks. Our app follows this pattern.

---

## 4. Phase 1: run it locally against the simulator (no dependencies on anyone)

Prerequisites: Node 22.11+, git, openssl. Docker is optional; the start script falls back to running the simulator from source.

```bash
cd govuk-one-login-experiment
npm install

# Step 1 - generate an RSA-2048 key pair (exact openssl commands from the docs)
npm run keys                       # -> keys/simulator_{private,public}_key.pem

# Step 2 - start the simulator, "registered" with our client ID, public key, redirect URIs
npm run simulator                  # terminal 1, http://localhost:3000

# Step 3 - start our relying party
npm run dev:sim                    # terminal 2, http://localhost:8080

# Step 4 - open http://localhost:8080 -> Sign in -> Prove identity -> Sign out

# Step 5 - automated checks (with both running)
npm run test:e2e                   # happy path: sign in, prove identity, sign out
npm run test:security              # 13 bad-token scenarios must all be rejected
```

Useful simulator controls:
- `curl localhost:3000/config`: view the current config.
- `INTERACTIVE_MODE=true npm run simulator`: pick the user and response for each journey in a form (good for demos and QA).
- `POST /config` with `{"responseConfiguration": {...}}` or `{"errorConfiguration": {...}}`: change users and errors at runtime.

---

## 5. Implementation steps (what the code does, and why)

Each step maps to a "must" in the docs. File references are to this repo.

| Step | What | Where | Doc requirement |
|---|---|---|---|
| 6 | **Discovery**: load `/.well-known/openid-configuration` once and cache it | `src/onelogin.js` `getOidcConfig` | Cache it; keep using the cache if One Login is briefly unavailable |
| 7 | **Authorize request**: `response_type=code`, `scope`, `client_id`, `redirect_uri`, random `state` + `nonce`, `vtr=["Cl.Cm"]` (or `["Cl.Cm.P2"]` + URL-encoded `claims`), `ui_locales=en\|cy` | `buildAuthorizeUrl` | `redirect_uri` must exactly match a registered one. Optional: JAR (signed request object), PKCE |
| 8 | **Token request**: `private_key_jwt` client assertion with `iss`=`sub`=client_id, `aud`=token URL or issuer, unique `jti`, `exp` (~5 min), `iat`; **User-Agent header set** | `handleCallback`, `userAgentFetch` | A missing User-Agent gets **403** |
| 9 | **Validate ID token**: signature against `jwks_uri` (key chosen by `kid`, `alg` must match), `iss`, `aud`, `exp`, `nonce`, **`vot` equals the requested credential level** | `handleCallback` | "You must perform all of the validation… or your integration may not be secure" |
| 10 | **/userinfo**: Bearer access token (expires in ~180s); `sub` must match the ID token | `handleCallback` | Don't use `sub` or `email` as your primary key. Map `sub` to your own user ID |
| 11 | **Validate `coreIdentityJWT`**: split `kid` into DID controller + key ID, fetch `https://identity[.integration].account.gov.uk/.well-known/did.json`, check controller = doc `id`, find the `assertionMethod` by `kid`, verify ES256, `iss`, `aud`=client_id, `sub`=ID token sub, `exp` | `src/identity.js` | Unknown `kid` means **do not trust**. Refresh the DID doc once to allow for key rotation |
| 12 | **Logout**: destroy our session, then redirect the browser to One Login `/logout?id_token_hint=…&post_logout_redirect_uri=…&state=…` | `/sign-out` in `src/server.js` | Required: the One Login session cookie persists even when the browser closes |
| 13 | **Session**: regenerate the session ID on sign-in; lifetime ≤ 1 hour | `src/server.js` | One Login session = 1 hour |

### Gotchas we hit while building (worth knowing before you start)

1. **`openid-client` v6 does not verify the ID token signature by default** for tokens fetched directly from `/token`. OIDC Core allows this, but One Login's docs say you **must** verify it. Our security test caught this: an invalidly signed ID token was accepted until we added an explicit JWKS check. **Check this in whatever library or platform you use.**
2. **`returnCode` is present but empty (`[]`) on success.** Only a non-empty list means identity was not proven. A naive `if (returnCode)` treats every success as a failure.
3. One Login signs ID tokens with **ES256** by default. Many libraries default to RS256, so configure it (or ask for RS256 in your client config).
4. `vtr` is a **JSON array inside a query string**: `vtr=["Cl.Cm"]`, URL-encoded.
5. The ID token's `vot` only ever contains the credential part (`Cl.Cm`), even on an identity journey. The identity level (`P2`) is inside the `coreIdentityJWT`.

---

## 6. Phase 2: move to the integration environment

1. **Register** (≈5 min) at https://admin.sign-in.service.gov.uk/register/enter-email-address. *Needs a recognised government email and a UK mobile (07/+44).* If no one on the team has one, a civil servant must register for us.
2. **Create the client config**: service name, redirect URI `http://localhost:8080/oidc/authorization-code/callback`, post-logout URI `http://localhost:8080/signed-out`, scopes `openid email phone`, public key = contents of `keys/integration_public_key.pem` (generate with `bash scripts/generate-keys.sh integration`), ID token alg ES256, contacts, landing page URL, sector identifier.
3. `cp .env.integration.example .env.integration` and set `OIDC_CLIENT_ID`. Then run `npm run dev:int`.
4. **Auth journey**: create a real test account (an email you can read; Gmail `+1` aliases work). For automated tests, choose the authenticator app and keep the TOTP secret. See `onboarding-examples/tools/totp`.
5. **Identity journey**: in the admin tool set *Prove user's identities = Yes* and add claims `coreIdentityJWT`, `returnCode`, `address`. **Email govuk-one-login@digital.cabinet-office.gov.uk for fictional test identities and their KBV answers.** You cannot complete P2 in integration without them.
6. Run the same manual journeys. `test:security` stays simulator-only, because integration can't inject errors.

## 7. Phase 3: production (out of scope for the experiment, but plan for it)

- Register for an **Engagement Manager** at https://www.sign-in.service.gov.uk/register **≥ 6 weeks** before go-live.
- Send the EM your tested integration client ID + ≥2 technical contacts. One Login emails a draft JSON production config. Fill in only the placeholders and return it. **Request ≥ 10 days before** private/public beta.
- Production: new client ID, `https://oidc.account.gov.uk/` discovery, a **new key pair**, ideally a **JWKS endpoint** (HTTPS, public, responds within 5s, unique `kid`, no IP allowlisting).
- Only call production from your production environment. After go-live, all changes go through the **Live Service Hub**.
- Add **back-channel logout** (`back_channel_logout_uri`). When a logout notification arrives, end all sessions for that user. *Not implemented here, because the simulator doesn't send these.*
- Usual service obligations still apply: GOV.UK Service Standard scoping, DPIA and data-sharing considerations for identity attributes, accessibility.

---

## 8. Dependencies on other people

| Dependency | Who | Needed for | Lead time | Blocks the local experiment? |
|---|---|---|---|---|
| Government email + UK mobile to register in the admin tool | A civil servant on our side (or partner department) | Phase 2 | Minutes, once we have the person | **No** |
| Ownership of the client config (can't be transferred later) | A stable team member | Phase 2+ | Decide up front | No |
| Fictional P2 test identities + KBV answers | GOV.UK One Login team (govuk-one-login@digital.cabinet-office.gov.uk) | Phase 2 identity journeys | Unknown; ask early | No |
| `returnCode` meanings | GOV.UK One Login team (same mailbox, disclosed on request for security reasons) | Handling failed identity checks | Unknown | No |
| Sector identifier choice / sharing users across services | Our architecture + any sibling services in our org | Before production | Org decision | No |
| Engagement Manager | GOV.UK One Login | Production | **≥ 6 weeks** | No |
| Production config creation | GOV.UK One Login | Production | **≥ 10 days** | No |
| `client_secret_post` exception (only if using a third-party platform) | GOV.UK One Login | Any env | Unknown | No |
| Network access to `*.account.gov.uk` from wherever we run integration tests | Our platform/infra | Phase 2 | — | No |
| Docker Desktop with host networking (if using the official compose files) | Our IT/device policy | Phase 1 on laptops (optional) | — | No (Node fallback) |

## 9. Running it as an experiment: suggested hypotheses and measures

- **Feasibility**: can we integrate (sign-in + identity + logout) with less than X days of engineering? Track actual effort per phase.
- **Fit**: does `P2` + `address` give us the attributes our service actually needs? Map each field we'd use to a user need. Anything we don't need, don't request.
- **User journey**: in integration, time the account-creation and identity journeys and walk them with a researcher; check the Welsh (`ui_locales=cy`) journey if relevant.
- **Operability**: behaviour during One Login key rotation (simulator: `PUBLISH_NEW_ID_TOKEN_SIGNING_KEYS` / `USE_NEW_ID_TOKEN_SIGNING_KEYS`), discovery outage (cached), session expiry.
- **Exit criteria** for "go to production planning": all of the security tests pass, the integration auth + P2 journeys work end-to-end, and the dependency table above has named owners.
