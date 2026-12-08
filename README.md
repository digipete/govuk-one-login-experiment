# GOV.UK One Login experiment

A minimal, readable relying party (Node 22, Express, `openid-client` v6, `jose`) that integrates with GOV.UK One Login. It covers sign-in (`Cl.Cm`), identity proving (`Cl.Cm.P2`) with core identity JWT validation, and logout. It runs locally against the official One Login simulator and switchess to the integration environment by changing one env file.

**Read the guide first:** the [team page](https://claude.ai/artifact/Bp7sX7cp2DqQZqChCaps7w) (private until shared with you; ask the owner for access) or the same content in [docs/SETUP-GUIDE.md](docs/SETUP-GUIDE.md). It has the step-by-step guide, the decisions you need to make, and who we depend on.

**See the user's journey:** the [plain-English walkthrough](https://digipete.github.io/govuk-one-login-experiment/) of signing in and proving your identity, screen by screen. It's published from [`docs/index.html`](docs/index.html) with GitHub Pages.

## Quick start (simulator)

```bash
npm install
npm run keys          # RSA 2048 key pair in ./keys (git-ignored)
npm run simulator     # terminal 1 - :3000 (Docker if available, else builds from source)
npm run dev:sim       # terminal 2 - :8080
open http://localhost:8080
```

Tests (both servers running):

```bash
npm run test:e2e        # sign in -> prove identity -> sign out, in headless Chromium (needs Playwright)
npm run test:security   # injects 13 bad-token scenarios via the simulator; all must be rejected
```

## Integration environment

```bash
bash scripts/generate-keys.sh integration
cp .env.integration.example .env.integration   # fill in from the client's admin tool page
npm run check:int   # proves client ID, redirect URL and key are accepted by real One Login
npm run dev:int     # then sign in for real at http://localhost:8080
```

## Hosting it

To put the prototype on the web behind a password, see [docs/HOSTING.md](docs/HOSTING.md). It uses Render via [`render.yaml`](render.yaml), but any Node 22 host works. GitHub Pages can't run it, because the private key has to stay on a server.

## Layout

| Path | Purpose |
|---|---|
| `src/onelogin.js` | Discovery, authorize URL (vtr/claims), token exchange, ID token + `vot` validation, userinfo, logout URL |
| `src/identity.js` | `coreIdentityJWT` validation via the DID document |
| `src/server.js` | Routes, session handling, `sub` to internal user ID mapping |
| `scripts/` | Key generation, simulator launcher, security test |
| `compose.yaml` | Docker Compose alternative for the simulator |

Not production-ready by design: in-memory sessions and users, single instance, no back-channel logout, no JWKS endpoint for our keys. See Phase 3 of the guide.
