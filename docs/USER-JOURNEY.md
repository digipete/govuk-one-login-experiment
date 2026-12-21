# The user journey: testing Assent as a member of the public

The prototype's home page is now a **user-facing service**: the pages someone sees when they use a service connected to GOV.UK One Login. There are no tokens, claims or JSON on these pages. The developer view with raw claims is still there at **`/developer`** (linked in the footer).

The pages follow the GOV.UK Design System's look and One Login's guidance. They don't use the GOV.UK crown, logotype or Transport font, because those are only for services on gov.uk. A "Prototype" banner on every page says it isn't a real service.

## The pages

```mermaid
flowchart TD
    A["/ Start page"] -->|Start now| OL1{{"GOV.UK One Login<br>sign in or create account (Cl.Cm)"}}
    OL1 --> B["/account<br>You need to prove your identity"]
    B -->|Prove your identity| C["/prove-your-identity<br>what you'll need, app / online / Post Office"]
    C -->|Continue| OL2{{"GOV.UK One Login<br>prove identity (Cl.Cm.P2)"}}
    OL2 -->|identity proven| D["/check-details<br>name, date of birth, address"]
    D -->|Confirm and continue| E["/confirmation<br>You've proved your identity"]
    OL2 -->|returnCode| F["/identity-not-confirmed"]
    OL1 & OL2 -->|"access_denied (stopped, lost session, failed)"| G["You did not finish"]
    P["Post Office result email"] --> R["/return (LandingPageUrl)"]
    R --> OL3{{"One Login (Cl.Cm, no password needed)"}} --> S["/identity-check-result"] -->|Continue| OL2
```

| Page | What the user sees | When |
|---|---|---|
| `/` | Start page: what the service is for, what you need, **Start now** | Always |
| `/account` | "You've signed in" or "Welcome, *name*", with a prompt to prove identity if not done yet | After sign-in |
| `/invite/{link}` | "You've been invited to prove your identity", with the application reference, the person's role and the email it was sent to. Asks people to sign in with the GOV.UK One Login they already have (their One Login home lists services they've used), then **Continue** | From the invitation email |
| `/invite/check-account` | "Check the account you signed in with": the invited email and the One Login email side by side, with **Sign in with a different account**, **Continue with this account** or **This invitation is not for me** | Signed in with a different email from the invited one |
| `/invite/not-for-you` | "You've been signed out": we've told the people handling the application | Chose *This invitation is not for me* |
| `/invite/use-identity` | "You've already proved your identity": **Use my confirmed identity**, or prove it again | Invited, and already proven |
| `/invite/already-confirmed` | "Your identity is already confirmed for this application" | Invitation opened again after confirming |
| `/invite/used` | "This invitation has already been used" | Someone else's link |
| `/prove-your-identity` | What you'll need and the three ways to do it (ID Check app, online, Post Office) | Before going to One Login |
| `/check-details` | Name, date of birth and address from One Login, with **Confirm and continue** | Identity proven |
| `/confirmation` | Green panel "You've proved your identity" with a reference number | Details confirmed |
| `/identity-not-confirmed` | "We could not confirm your identity", what to do next; return codes are under *Technical details (for testers)* | One Login sent a `returnCode` |
| *You did not finish* | Stopped part way, lost session or switched browser; **Try again** | `?error=access_denied` |
| *Service unavailable* | "You cannot use Assent at the moment" | `?error=unauthorized_client` (client deactivated) |
| `/identity-details-missing` | "We did not receive your identity details", with what to check | Identity proven but no `coreIdentityJWT` came back |
| `/settings` | Journey settings for testers (see below) | Any time |
| `/session-expired` | "Your session has timed out", **Sign in again** | No sign-in in progress, or no session on a signed-in page |
| `/return` | Starts sign-in, then shows `/identity-check-result` "Get the result of your identity check" | One Login's in-person return link |
| `/signed-out` | "You have signed out" of Assent and GOV.UK One Login | After **Sign out** |

A returning user is recognised: their proven identity is kept against our own user ID (never One Login's `sub`), so the next sign-in goes straight to "Welcome, *name*".

## Applications and invitations

Several people can be on one application. An **operational user** (staff) creates a reference for the application and invites each person who needs to prove their identity. Each person gets their **own link**, which carries the reference, so they never type it. People can't join an application by typing a reference.

```mermaid
flowchart LR
    OP["Operational user"] -->|"Add a new reference"| APP[("Application ASN-4821-KQ")]
    OP -->|"Invite Kim (executor)"| LA["Kim's personal link"]
    OP -->|"Invite Sam (beneficiary)"| LB["Sam's personal link"]
    LA --> KA["Kim signs in, account checked,<br>then proves identity"] --> APP
    LB --> SB["Sam signs in, account checked,<br>then proves identity"] --> APP
    APP --> FIND["Find a reference:<br>who's confirmed, who's outstanding"]
```

### The operational screens (`/operational`)

| Page | What staff see |
|---|---|
| `/operational` | **Add a new reference**, **Find a reference** and a list of recent references |
| `/operational/references/new` | Enter a reference, or leave it blank to create one like `ASN-4821-KQ`, plus an optional note (for example the property address). A reference can't be created twice |
| `/operational/references/{ref}` | The reference, counts (invited, confirmed, needs review) and a table of **identity checks requested**: name, role, email, status, the name One Login confirmed, and **Resend** |
| `/operational/references/{ref}/invite` | Name, email and role (executor, administrator, beneficiary, attorney, person lodging the application, other). The same email can't be invited twice to one reference |
| *Invitation sent* | A **preview of the email** the person would receive, with their working personal link. No email is actually sent |
| `/operational/find?reference=` | Goes to the reference, or says it wasn't found |
| `/operational/references/{ref}/people/{id}` | Click a person's name. **What GOV.UK One Login returned**: outcome or return code, level of confidence (P2), verified name and date of birth, the photo ID used (number masked), address (town and postcode only), route, whether the signed credential is still valid, and other applications the same check is used for. **View full details** shows the document number, full address and the raw credential, and each view is recorded. **Keeping this information** shows when it was collected, a review-by date, any removals and how many times full details were viewed |

Statuses for each person: *Invitation sent*, *Invitation opened*, *Signed in*, *Identity check started*, *Identity confirmed*, *Identity not confirmed*, *Did not finish*, *Identity details not received*, *Opened by someone it wasn't for*.

### Review flags

Any route that isn't the straightforward one (invitation → sign in with the invited email → prove identity) is flagged for caseworkers. The reference page shows *N to review* against the person and a **Needs review** count. The person's page lists each flag under **Review notes**, with when it happened. Flags are never removed.

| Flag | When |
|---|---|
| Continued with a different email address | They chose **Continue with this account** (the note shows both emails) |
| Signed in with another account first, then switched | They chose **Sign in with a different account** (the note shows the first email) |
| Someone said this invitation wasn't for them | They chose **This invitation is not for me**. The link stays usable |
| Another One Login account tried to use this link | A second account signed in with a link someone else already claimed |
| The name confirmed by One Login differs from the invitation | Last name or first initial differ (Kim and Kimberley count as the same) |
| Used an identity proved earlier | They chose **Use my confirmed identity** rather than a new check (the note shows when it was proved) |
| Identity not confirmed at first, then confirmed | A failed check before a successful one |

### What's kept from each identity check

When someone's identity is confirmed, Assent keeps an **evidence record** for that check: the signed credential exactly as One Login sent it (so it can be re-verified later), plus the name, date of birth, address and photo ID details read from it. HMLR can apply its own retention rules to it through the back-office API: fetch it, remove the addresses, documents or raw credential, or delete it. Nothing is deleted automatically. The review-by date (6 years after collection) is a placeholder until HMLR's retention schedule sets it.

- **Photo ID details only come back if asked for.** One Login returns passport or driving licence details only when the `passport` and `drivingPermit` claims are switched on for **assent** in One Login's admin tool *and* ticked in **Journey settings**. By default Assent asks for the core identity, the address and the return code, so the photo ID row says it wasn't requested.
- **What One Login doesn't share.** Evidence scores (GPG 45 strength, validity, verification and activity), contra-indicators (fraud signals) and which route the person took. One Login acts on these itself. Assent infers *Post Office* when the result came back from an in-person check.

### How the links work

- **Sign in first, then the account is checked.** The link always starts with sign-in only, even in same-request mode. Back in Assent, the One Login email is compared with the invited email, ignoring capitals and spaces.
- **Same email:** the link is claimed and the person goes straight on to prove their identity.
- **Different email:** the link is **not** claimed yet. The person sees both emails and chooses:
    - **Sign in with a different account**: signs them out of One Login (otherwise One Login would silently sign them back in) and back to sign-in. If they come back with a different email again, the page says they can continue with this account.
    - **Continue with this account**: for example, invited at an old or work address. The link is claimed and flagged.
    - **This invitation is not for me**: signs them out, leaves the link unclaimed and tells staff.
- **Personal to one account.** Once claimed, a link only works for that One Login account. Anyone else is told *This invitation has already been used*, and the attempt is flagged. Only a hash of the link is stored, so it can't be read back from the database.
- **Lasts 28 days.** **Resend** makes a new link, and the old one stops working.
- **Already proved their identity?** They can **use their confirmed identity** for the new application without going through One Login again, or prove it again.
- **Same-request mode** (Journey settings) doesn't apply to invitations: the account has to be checked before any identity check.

### Identities and applications

A person can have one or more identity checks over time, and each confirmed check can be used by any number of applications, or by none.

```mermaid
flowchart LR
    P["Person"] --> C1["Identity check<br>(confirmed)"]
    C1 --> X["Application ASN-4821-KQ"]
    C1 --> Y["Application ASN-7730-BD"]
    Q["Another person"] --> C2["Identity check<br>(confirmed)"]
    C2 -. "not linked yet" .-> N["No application"]
```

- **No invitation?** People can still sign in and prove their identity. It isn't linked to an application until they're invited, and then they can use it without proving again.
- **Applications stay on the check they were linked to.** Proving again later creates a new check that belongs to the person and can be used for new applications. Applications already confirmed keep their original check.
- **What people see:** the confirmation page shows "*N of M people have confirmed their identity*" (everyone invited counts), and *Your account* lists their applications. Other people's names are never shown to users.
- **Post Office checks:** the result is added to the application the person was invited to, even days later.
- **Back office API:** `GET /internal/v1/applications/{reference}` (AWS-signed, see [openapi.yaml](openapi.yaml)) returns every invitation and every person's outcome, with the `identityCheckId` each relies on. `GET /internal/v1/identity-checks/{checkId}` returns one check and every application that uses it.

**Prototype limits.** The operational screens are protected only by the prototype password, not by staff sign-in and permissions. Form posts from other websites are refused. No email is sent. A real service would also check references against its case records.

## Journey settings: play with the assent configuration

One Login doesn't publish a client's configuration, and the service has to ask for what it wants on every request. So the prototype has a **Journey settings** page (`/settings`, linked in the banner and footer) where you choose what it asks One Login for. Line it up with assent in the [admin tool](https://admin.sign-in.service.gov.uk/), or deliberately ask for something assent doesn't allow and see what happens. Settings are kept per browser; **Reset to defaults** restores the server's defaults.

| Journey setting | Admin tool setting on assent | Sent as |
|---|---|---|
| Scopes: `email`, `phone`, `wallet-subject-id` (default: `email` only) | Scopes | `scope` (`openid` always) |
| Level of authentication: `Cl.Cm` or `Cl` | Level of authentication | `vtr` |
| Prove identity: separate step / same request / no | Prove user's identities (P2) | `vtr` `…P2` |
| Identity claims: core identity, address, passport, driving licence, return code | Claims | `claims` |
| Language: English / Welsh | (none) | `ui_locales` |
| PKCE | PKCE enforced (if set for the client) | `code_challenge`, S256 |
| ID token signing algorithm: ES256 / RS256 | ID token signing algorithm | Checked when the token comes back |

Signed-in pages have a **What was asked for and returned (for testers)** panel. It shows the exact request, the `vot` achieved and which attributes `/userinfo` returned. When One Login refuses a request, the error page has a **What to check** panel that names the likely admin-tool setting.

Experiments to try:

| Change | What should happen |
|---|---|
| Untick **Phone** in the admin tool but leave it ticked here | One Login returns `invalid_scope`; the page says which setting to check |
| Switch off **Prove user's identities** in the admin tool, keep identity on here | One Login refuses the P2 request (`invalid_request` or `access_denied`) |
| Untick the core identity claim here | You prove your identity but get *We did not receive your identity details* |
| Untick the return code claim, then fail the identity check | `access_denied` (*You did not finish*) rather than *We could not confirm your identity* |
| Change **ID token signing algorithm** in the admin tool but not here | Sign-in fails at the token check with a hint about the algorithm |
| Choose **Welsh** | One Login's screens appear in Welsh |
| Identity **in the same request** | Start now goes through sign-in and identity proving in one trip |

Admin tool changes can take a few minutes to apply.

The simulator in the AWS `dev` environment ignores most of these settings. Use the real integration environment (below) to see One Login's real behaviour.

## Test it with One Login's test identities

These steps use the real One Login **integration** environment, so you go through One Login's real screens. Follow One Login's guide, [Using the integration environment for end-to-end testing](https://docs.sign-in.service.gov.uk/test-your-integration/using-integration-for-testing/).

### Before you start (dependencies)

| What | Who | How |
|---|---|---|
| **Test identities** (test user data, including security question answers) and **return code guidance** | GOV.UK One Login onboarding team | Email [govuk-one-login@digital.cabinet-office.gov.uk](mailto:govuk-one-login@digital.cabinet-office.gov.uk?subject=Request%20for%20GOV.UK%20One%20Login%20test%20user%20details%20and%20return%20code%20guidance) with assent's client ID (`Gvm_BfObaUztxJi4DaPnjYtm1Fg`) |
| **Identity proving switched on** for assent | You | Admin tool → assent → *Prove user's identities*. The `coreIdentityJWT`, `address` and `returnCode` claims must be allowed. Add `passport` and `drivingPermit` too (and tick them in Journey settings) if you want caseworkers to see which photo ID was used |
| **Landing page URL** (for the Post Office journey) | You | Admin tool → assent → *Landing page URL* → `https://<your host>/return` (or `http://localhost:8080/return` locally) |
| An email address you can read | Each tester | One Login emails a 6-digit code. Gmail users can add `+1`, `+2`… for extra accounts, for example `you+1@gmail.com` |

Never use real personal details. One Login's terms for the integration environment say to use only the example data they provide.

### Where to run it

- **On your laptop:** `npm run dev:int`, then open <http://localhost:8080>.
- **Hosted:** on Render (see [HOSTING.md](HOSTING.md)) or the AWS `integration` environment (see [AWS-DEPLOYMENT.md](AWS-DEPLOYMENT.md)). The AWS `dev` environment uses the One Login *simulator*, which skips One Login's screens. It's good for checking the pages, but not for test identities.

### Script for a successful identity journey

1. Go to the start page and select **Start now**.
2. Select **Create a GOV.UK One Login** and enter your email address.
3. Enter the 6-digit code from the email "Your security code for your GOV.UK One Login".
4. Create a password, choose how to get security codes, then select **Continue**.
5. Back in Assent, on "You need to prove your identity", select **Prove your identity**, then **Continue**.
6. At One Login, select **Continue**. When asked if you have photo ID, select **Yes**. Select **Yes, I am on a computer or tablet**, then **I don't have either of these** for the smartphone question.
7. Choose **UK photocard driving licence** or **UK passport** and enter the document details from a **test identity**.
8. Enter the test identity's postcode, find the address, and enter the year they started living there.
9. Confirm the details, then answer the security questions from the test identity. You must get at least 3 right and no more than 1 wrong.
10. Back in Assent, check that **Check your details** shows the test identity's name, date of birth and address. Select **Confirm and continue**.
11. You should see **You've proved your identity**. Select **Sign out**.

### Unhappy paths to try

| Try this | Expected in Assent |
|---|---|
| At step 7, enter a wrong date of birth or document number, then **Prove your identity another way** → **Continue** | *We could not confirm your identity*, with a return code under *Technical details*. Because Assent asks for the `returnCode` claim, One Login sends a code rather than `access_denied` |
| Close the tab at One Login, then go back to the start page and **Start now** | One Login resumes, or Assent shows *You did not finish* with **Try again** |
| Wait more than an hour after signing in, or press Back after signing in and reload the callback | *Your session has timed out* |
| Sign out, then sign in again with the same account | Straight to *Welcome, name*: you're recognised and don't prove your identity again |

Ask the One Login team what each return code letter means. The meanings aren't published, so keep them off user-facing pages.

### The Post Office (in-person) journey

You can't run the real in-person journey in integration. One Login provides the [f2f-test tool](https://github.com/govuk-one-login/onboarding-examples/blob/main/tools/f2f-test/README.md) to simulate the return. To check the pages, open `/return`: you're signed in, see *Get the result of your identity check*, and **Continue** collects the result.

## Automated tests

`npm run test:journey` (simulator) walks every page above, including the operational screens. It uses the simulator's `/config` to play a brand-new user, a failed check (`returnCode` `C`), a cancelled journey, an expired session and an in-person return. It also covers invitations (personal links, a link used by a second account, resend, a different sign-in email), one identity check shared by two applications, and the caseworker evidence page: masked by default, full views recorded, a passport number, and fetching, redacting and deleting through the back-office API. It runs in CI on every pull request and push to `main`.
