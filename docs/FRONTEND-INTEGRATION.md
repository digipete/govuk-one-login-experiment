# Front-end integration contract

This is for whoever builds the front end (person or agent). The front end is a **separate
server-side web app**. This service does the GOV.UK One Login work. The front end never
handles One Login tokens, keys or secrets.

The machine-readable contract is [openapi.yaml](openapi.yaml). A working reference client is
[test/handoff.mjs](../test/handoff.mjs), and it runs against every deploy.

## The flow

```
 Browser                Front-end server (FE)                 This service (AUTH)              One Login
    │  click "Sign in"          │                                     │                            │
    │──────────────────────────▶│ state = random, keep in FE session  │                            │
    │◀── 302 AUTH/sign-in?return_to=FE/auth/callback&state=… ─────────│                            │
    │─────────────────────────────────────────────────────────────────▶│── 302 /authorize ─────────▶│
    │◀───────────────────────────── user signs in ─────────────────────────────────────────────────│
    │─────────────────────────────────────────────────────────────────▶│ validates tokens, links user
    │◀── 302 FE/auth/callback?code=…&state=… ─────────────────────────│                            │
    │──────────────────────────▶│ check state                         │                            │
    │                           │── POST /internal/v1/handoff/redeem ▶│  (SigV4-signed, IAM)       │
    │                           │◀── { user: { userId, email, … } } ──│                            │
    │◀── FE's own session ──────│                                     │                            │
```

## Browser-facing endpoints (redirect the user's browser to these)

Base URL: the environment's `app_url` output, for example `https://abc123.execute-api.eu-west-2.amazonaws.com`.

| Endpoint | Purpose | Comes back to `return_to` with |
|---|---|---|
| `GET /sign-in?return_to=<url>&state=<s>` | Sign in (`Cl.Cm`, low assurance) | `?code=…&state=…`, or `?error=…&state=…` |
| `GET /verify?return_to=<url>&state=<s>` | Prove identity (`Cl.Cm.P2`). Signs in first if needed | `?code=…&state=…`, plus `identity_error=not_proven` if the checks failed |
| `GET /sign-out?return_to=<url>` | Ends this service's session **and** the One Login session | Lands on `return_to` (no parameters) |

Rules:

- `return_to` must **exactly** match a registered URL: origin plus path, with no query string or fragment. Anything else is refused with a 400 page, so this service can't be used as an open redirect.
- `state` is yours: up to 512 printable ASCII characters, echoed back unchanged. Generate it randomly per attempt, bind it to the browser (your session cookie), and **reject the callback if it doesn't match**. That is your CSRF protection.
- The deployed prototype sits behind HTTP basic auth (the browser shows a password prompt once per session; user `prototype`, password in Secrets Manager). `/internal/*` is exempt, so your server's SigV4 calls are unaffected. When the front end is ready for real users, set `require_prototype_password = false` for that environment.
- The possible `error` values are One Login's (`access_denied`, `login_required`, …) or `server_error`, which means our checks failed and an alarm counter went up.

## Server-to-server API (your server calls these, never the browser)

Base: `<app_url>/internal/v1`. Every request **must be signed with AWS Signature V4**
(service `execute-api`, region `eu-west-2`) using credentials from the
`frontend_caller_role_arn` role. Unsigned or wrongly signed requests are rejected by API
Gateway with `403` before they reach the app.

| Call | Returns |
|---|---|
| `POST /handoff/redeem` with body `{"code":"…"}` | `200 {"user": User}`. `400 {"error":"invalid_grant"}` if the code is unknown, already used or older than **60 s** |
| `GET /users/{userId}` | `200 {"user": User}`, or `404` |
| `GET /applications/{reference}` | `200 {"application": …}`: the people on it, their invitations and statuses, and which identity check each relies on. `404` if unknown |
| `GET /identity-checks/{checkId}` | `200 {"identityCheck": …}`: outcome, confirmed name and date of birth, and the applications it's used for. `404` if unknown |
| `GET /identity-checks/{checkId}/evidence` | `200 {"evidence": Evidence}`: what One Login returned, including the signed `coreIdentityJWT` (its signature is checked again on each fetch). Each fetch is logged on the record. `404` if none, `410` if deleted |
| `POST /identity-checks/{checkId}/evidence/redact` with body `{"fields":["documents"\|"addresses"\|"credential"]}` | `200 {"redactions": […]}`. `400` for an unknown field |
| `DELETE /identity-checks/{checkId}/evidence` | `204`. Leaves a record of when it was deleted and by whom |

The evidence calls are for HMLR's retention policy: nothing is deleted automatically. Each evidence record has a placeholder `reviewBy` date (6 years after collection) that nothing enforces yet. One Login doesn't return GPG 45 scores, contra-indicators or the route taken, so the record can't include them.

The `User` object:

```json
{
  "userId": "4e23ac7a-cf9c-4b6b-ae61-68ba2f2d1944",
  "email": "someone@example.com",
  "emailVerified": true,
  "phoneNumber": "+447700900000",
  "phoneNumberVerified": true,
  "authLevel": "Cl.Cm",
  "identity": null,
  "identityChecks": [],
  "applications": [],
  "firstSeen": "2026-12-02T16:30:01.000Z",
  "lastSignInAt": "2026-12-02T16:30:01.000Z"
}
```

After a successful identity journey, `identity` is filled in:

```json
{ "vot": "P2", "vc": { "credentialSubject": { "name": [...], "birthDate": [...] } }, "address": [...], "checkId": "...", "verifiedAt": "..." }
```

`identity.checkId` is the identity check it came from; `identityChecks` lists every check the person has done, and `applications` the references they're on.

- **Key your users on `userId`.** It's stable per person. Never use email: users can change it.
- `identity` survives later low-assurance sign-ins until a new identity journey replaces it.
- Responses are `Cache-Control: no-store`. Don't cache identity data longer than you need it.

### Signing requests (Node 22 example)

```js
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";
import { fromTemporaryCredentials } from "@aws-sdk/credential-providers";

const AUTH = process.env.AUTH_BASE_URL; // app_url output
const credentials = fromTemporaryCredentials({
  params: { RoleArn: process.env.AUTH_CALLER_ROLE_ARN, RoleSessionName: "frontend" }, // frontend_caller_role_arn
});
const signer = new SignatureV4({ service: "execute-api", region: "eu-west-2", credentials, sha256: Sha256 });

export async function redeem(code) {
  const url = new URL(`${AUTH}/internal/v1/handoff/redeem`);
  const body = JSON.stringify({ code });
  const req = await signer.sign({
    method: "POST", protocol: "https:", hostname: url.hostname, path: url.pathname, body,
    headers: { host: url.hostname, "content-type": "application/json" },
  });
  const res = await fetch(url, { method: "POST", headers: req.headers, body });
  if (res.status === 400) return null; // invalid/used/expired code: restart sign-in
  if (!res.ok) throw new Error(`auth service ${res.status}`);
  return (await res.json()).user;
}
```

Other languages: any AWS SDK can sign (`botocore` `SigV4Auth` in Python, `aws-sigv4` in Rust, and so on).
From a shell, curl can sign too:

```bash
curl --aws-sigv4 "aws:amz:eu-west-2:execute-api" --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
  -H "x-amz-security-token: $AWS_SESSION_TOKEN" ...
```

## Onboarding the front end

Change the environment's tfvars (for example [infra/envs/dev.tfvars](../infra/envs/dev.tfvars)) and deploy:

```hcl
frontend_return_urls = [
  "https://frontend.example.gov.uk/auth/callback",
  "https://frontend.example.gov.uk/signed-out",
]
# The IAM role your front-end server runs as (Lambda/ECS task role, in any AWS account).
# Empty = any principal in THIS account that has sts:AssumeRole permission.
frontend_trusted_principals = ["arn:aws:iam::111122223333:role/frontend-server"]
```

Then give the front end two outputs: `app_url` and `frontend_caller_role_arn`.

If the front end runs in another AWS account, its role also needs permission there to call
`sts:AssumeRole` on `frontend_caller_role_arn`. If it doesn't run on AWS at all, use
[IAM Roles Anywhere](https://docs.aws.amazon.com/rolesanywhere/latest/userguide/introduction.html)
(certificate-based) rather than long-lived access keys.

## Security requirements for the front end

- [ ] Serve over HTTPS only. Your callback URL must be `https://` in every hosted environment.
- [ ] Use a random `state` per sign-in attempt, checked on return. Then redeem the code **immediately**: it is single-use and lasts 60 s.
- [ ] Never send the code, credentials or `/internal` responses to the browser. Use your own `HttpOnly`, `Secure`, `SameSite=Lax` session cookie.
- [ ] Keep your session no longer than 1 hour, to match One Login. To re-check, send the user to `/sign-in` again; it's silent if their One Login session is still alive.
- [ ] Sign-out: clear your session, then redirect to `/sign-out?return_to=…`, so the One Login session ends too.
- [ ] Only request identity (`/verify`) if the service needs it. Identity attributes are personal data and need a DPIA.

## Known limits (experiment)

- There's no back-channel logout yet: if the user signs out of One Login elsewhere, your session continues until it expires.
- There's no custom domain. The URL is the API Gateway default; it changes only if the environment is destroyed and recreated.
- In `dev`, the identity provider is the One Login **simulator**, which always signs in the same fictional user.
