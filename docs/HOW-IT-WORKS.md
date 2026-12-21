# How it works, in plain English

A short, non-technical explanation of the pieces that make up the Assent prototype: what each one does, and what we rely on GOV.UK One Login for. Use it to explain the experiment to colleagues who don't need the technical detail. It's also published as a [team page](https://claude.ai/artifact/Tw9XE8JNxpGS7iotRHZBig).

## The big picture

Think of Assent as a building with a reception desk:

- **GOV.UK One Login** is the government's ID checking office down the road. It checks who people are, so we don't have to.
- **Our service** is our own building: the pages people see, and the staff behind them who deal with One Login.
- **AWS (Amazon Web Services)** is the landlord: it provides the building, the electricity and the locks, and we pay for what we use.

```mermaid
flowchart LR
    U["👤 Member of the public<br>(any browser)"]
    subgraph OURS["Our service (runs in AWS)"]
        FE["Pages people see<br>start, account, check your details"]
        BE["Behind the scenes<br>talks to One Login, keeps track of who's signed in"]
    end
    OL["🏛️ GOV.UK One Login<br>sign-in and identity checks"]
    U <--> FE
    FE <--> BE
    BE <--> OL
    U <-.->|"signs in and proves identity<br>on One Login's own pages"| OL
```

## 1. The front end: what people see

These are the web pages someone uses in their browser:

- **Start page.** What the service is for, what you'll need, and a **Start now** button.
- **Your account.** Shows you're signed in, and asks you to prove your identity if you haven't yet.
- **Invitations.** Staff invite each person on an application by email. Each person gets their own link, which already knows the application's reference, so they never have to type it. The invitation asks people to use the GOV.UK One Login they already have.
- **Check the account you signed in with.** If someone signs in with a different email from the one they were invited at, they're shown both and choose: sign in with another account, continue with this one, or say the invitation isn't for them. See [how identities and applications fit together](#how-identities-and-applications-fit-together).
- **Operational screens** (for staff). Add a new reference, invite people to prove their identity, and find a reference to see who has confirmed their identity and who hasn't. In the prototype, the invitation email is shown on screen rather than sent. Click a person to see **what One Login returned** for them: level of confidence, verified name, date of birth, address and photo ID, masked until a caseworker asks for full details (which is recorded).
- **Prove your identity.** Explains what happens next (photo ID, the app, online or at a Post Office) before sending you to One Login.
- **Check your details.** Shows your name, date of birth and address, as confirmed by One Login.
- **Confirmation.** "You've proved your identity", with a reference number.
- **When things go wrong.** Clear pages for "we could not confirm your identity", "you did not finish", "your session has timed out" and "service unavailable".
- **Post Office return.** A page that welcomes people back after an in-person identity check.
- **Journey settings** (for our testers only). Lets us change what we ask One Login for, to try out different set-ups.

The front end never asks for passwords or photo ID itself. Whenever someone needs to sign in or prove who they are, it hands them over to One Login, and they come back when they've finished.

In a real service, these pages could be built by a separate front-end team. The prototype includes a way for a separate front end to plug in (see [FRONTEND-INTEGRATION.md](FRONTEND-INTEGRATION.md)).

## How identities and applications fit together

A proven identity belongs to the **person**, not to an application. One application can have several people on it. One person can use the same proven identity for several applications, or for none yet.

Each time someone proves their identity with One Login, we keep a record of that check: whether it passed, the confirmed name and date of birth, and when. For confirmed checks we also keep an **evidence record**: everything One Login sent back, including its signed credential, so HMLR can apply its own retention rules (see [what we keep](#what-we-keep-from-each-identity-check)).

An example, with made-up people:

```mermaid
flowchart LR
    Sam["Sam"] --> C1["✅ Confirmed<br>3 March"]
    Priya["Priya"] --> C2["✅ Confirmed<br>5 March"]
    Alex["Alex"] --> C3["✅ Confirmed<br>9 March"]
    Jo["Jo"] --> C4["❌ Not confirmed<br>12 March"]
    C1 --> A1["ASN-4821-KQ"]
    C1 --> A2["ASN-7730-BD"]
    C2 --> A1
    C3 -.-> N["No application yet"]
    C4 --> A2
```

| Person | Their identity check | Used for | What it shows |
|---|---|---|---|
| Sam | Confirmed, 3 March | ASN-4821-KQ, ASN-7730-BD | Proved once, used for two applications |
| Priya | Confirmed, 5 March | ASN-4821-KQ | On the same application as Sam |
| Alex | Confirmed, 9 March | No application yet | Can link it to an application later, without proving again |
| Jo | Not confirmed, 12 March | ASN-7730-BD | Can try again; the application shows they're not confirmed yet |

What the back office sees for each application:

| Application | People on it | Progress |
|---|---|---|
| ASN-4821-KQ | Sam (confirmed), Priya (confirmed) | 2 of 2 confirmed |
| ASN-7730-BD | Sam (confirmed), Jo (not confirmed) | 1 of 2 confirmed |

The rules:

- **Prove once, use many times.** Someone already proven who is invited to another application uses the same identity. No need to go through One Login again.
- **No application is fine.** People can prove their identity before they're invited to anything. When they're invited later, they use the identity they already proved.
- **Applications don't change check.** An application stays on the check it was linked to. If someone proves again later, the new check is only used for new applications.
- **Who sees what.** People see their own details and a count, like "1 of 2 confirmed". Only staff see everyone on an application.
- **Anything unusual is flagged.** A different email, switching accounts, "this isn't for me", someone else trying the link, a name that differs from the invitation, reusing an older check, or a failed check before a successful one. Caseworkers see each one, with when it happened, so they can review it.
- **Post Office checks.** The result goes to the application the person was invited to, or to none if they started without an invitation.
- **Joining an application.** Only by invitation. Each person gets their own link and signs in first. The link becomes theirs only once their account is checked: straight away if the email matches, or once they choose to continue with a different one.

## What we keep from each identity check

When One Login confirms someone's identity, we keep:

- **The signed credential**, exactly as One Login sent it. We can check later that it really came from One Login and hasn't been changed.
- **What it says:** the level of confidence (P2), the verified name and date of birth, the address, and the photo ID used (passport or driving licence number and expiry, but only if we asked One Login for them).
- **Who has looked at it.** Caseworkers see masked details by default. Viewing the full details, or fetching the record through the back-office API, is recorded.
- **A review-by date.** A placeholder of 6 years after collection. Nothing is deleted automatically: HMLR's systems can remove parts of the record or delete it through the back-office API, when HMLR's retention schedule says so.

One Login **doesn't** tell us its evidence scores (GPG 45), fraud signals (contra-indicators) or which route someone used to prove their identity. It acts on these itself, and sends a return code instead of an identity if the check fails.

## 2. Behind the scenes: the part in AWS

This is the machinery nobody sees. It runs on Amazon Web Services (AWS) in London.

| Piece | What it does, in plain terms | Everyday comparison |
|---|---|---|
| **The app** (AWS Lambda) | Our code. It sends people to One Login, checks that what comes back is genuine and hasn't been tampered with, and decides which page to show next. It only runs when someone uses it. | The receptionist, who only clocks on when a visitor arrives |
| **The front door** (API Gateway) | Gives the service its web address and passes visitors through to the app. | The building's entrance and street address |
| **The memory** (DynamoDB) | Remembers who is signed in and our own reference for each person (so returning users are recognised), plus applications, invitations, identity checks and what One Login returned for them. It never stores passwords or photos. | The visitor book and the case files |
| **The safe** (Secrets Manager) | Holds the secret key that proves to One Login that requests really come from us, plus the prototype's password. | A locked key cabinet |
| **The monitoring** (CloudWatch) | Records what happened, shows a health dashboard, and emails an alert if something goes wrong. | CCTV and a fire alarm |
| **The delivery pipeline** (GitHub Actions) | Every time we change the code, it tests the change automatically and, if the tests pass, puts the new version live. If the new version fails its checks, it switches back to the last working one. | A quality check before anything leaves the factory |

There's also a **password on the whole prototype**, so only our team and testers can use it while it's an experiment.

## 3. What we rely on GOV.UK One Login for

One Login does all the hard, sensitive work. We don't build any of this ourselves:

- **Accounts.** Creating a GOV.UK One Login, and email address and password management.
- **Signing in securely.** Including the 6-digit security codes sent by text message or an authenticator app.
- **Proving identity.** Checking a passport or driving licence, the GOV.UK ID Check app (face matching), security questions, and in-person checks at a Post Office.
- **Telling us the result.** Either a confirmed name, date of birth and address, or a code saying the check didn't succeed.
- **Emails to users.** For example, security codes and "your Post Office result is ready".
- **Help for users.** One Login's own support for problems with their account or identity check.
- **Its own pages, in English and Welsh.**
- **The rules of the road.** What we're allowed to ask for is set in One Login's **admin tool** for our service, called **assent**. It covers which details we can request, whether identity proving is switched on, and which web addresses are allowed.

What this means for us:

- We never see anyone's photos or passwords. We only get a passport or driving licence *number* (and expiry date) if we ask for it, and we keep it in the evidence record for that check.
- We keep an **evidence record** for every confirmed identity check, including the signed credential One Login sent, so HMLR can run its own retention rules on it (fetch, redact or delete through the back-office API).
- One Login doesn't tell us GPG 45 evidence scores, fraud signals (contra-indicators) or which route someone took to prove their identity.
- A person can use the same GOV.UK One Login across many government services.
- If One Login is unavailable, people can't sign in to our service either.

At the moment we use One Login's **integration environment**, a test version that uses made-up test people. Going live would need a separate onboarding with the One Login team.

## Who we depend on

| For | We depend on |
|---|---|
| Sign-in and identity checks | The GOV.UK One Login team (service availability, test identities, return code guidance, going live) |
| Hosting | Amazon Web Services (our AWS account) |
| Storing and delivering the code | GitHub |
| Configuration of assent | Our team, in One Login's admin tool |

## Where to find more

- [User journey and testing guide](USER-JOURNEY.md): the pages in detail, and how to test them with One Login's test identities.
- [Walkthrough page](https://digipete.github.io/govuk-one-login-experiment/): the user's journey, screen by screen.
- [Setup guide](SETUP-GUIDE.md) and [AWS deployment](AWS-DEPLOYMENT.md): the technical detail.
