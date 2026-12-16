import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Three ways to run:
//  - locally: values from an --env-file, private key from ./keys
//  - on a Node host such as Render: secrets in environment variables (see docs/HOSTING.md)
//  - on AWS Lambda: secrets fetched from Secrets Manager at cold start (see docs/AWS-DEPLOYMENT.md)
export const onLambda = Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

async function readSecret(arn) {
  const { SecretsManagerClient, GetSecretValueCommand } = await import("@aws-sdk/client-secrets-manager");
  const sm = new SecretsManagerClient({});
  const out = await sm.send(new GetSecretValueCommand({ SecretId: arn }));
  if (!out.SecretString) throw new Error(`Secret ${arn} has no string value`);
  return out.SecretString;
}

// Private key: on AWS from Secrets Manager; on a host, the PEM in the OIDC_PRIVATE_KEY secret
// (real line breaks or literal "\n" both work); locally, OIDC_PRIVATE_KEY_FILE in ./keys.
async function loadPrivateKey() {
  if (process.env.OIDC_PRIVATE_KEY_SECRET_ARN) return readSecret(process.env.OIDC_PRIVATE_KEY_SECRET_ARN);
  if (process.env.OIDC_PRIVATE_KEY) return process.env.OIDC_PRIVATE_KEY.replace(/\\n/g, "\n").trim() + "\n";
  const file = resolve(required("OIDC_PRIVATE_KEY_FILE"));
  try {
    return readFileSync(file, "utf8");
  } catch {
    throw new Error(
      `Private key not found at ${file}. Run \`npm run keys\` (simulator) or ` +
        "`bash scripts/generate-keys.sh integration` first, or set OIDC_PRIVATE_KEY."
    );
  }
}

async function loadSessionSecret() {
  if (process.env.SESSION_SECRET_ARN) return readSecret(process.env.SESSION_SECRET_ARN);
  return required("SESSION_SECRET");
}

async function loadPrototypePassword() {
  if (process.env.PROTOTYPE_PASSWORD_SECRET_ARN) return readSecret(process.env.PROTOTYPE_PASSWORD_SECRET_ARN);
  return process.env.PROTOTYPE_PASSWORD;
}

// Accept PKCS#1 ("BEGIN RSA PRIVATE KEY") as well as PKCS#8; the signing library needs PKCS#8.
const toPkcs8 = (pem) => createPrivateKey(pem).export({ type: "pkcs8", format: "pem" });

// GOV.UK Pay (optional): API key and webhook signing secret, from Secrets Manager on AWS.
const optionalSecret = (arnVar, plainVar) =>
  process.env[arnVar] ? readSecret(process.env[arnVar]) : Promise.resolve(process.env[plainVar] || undefined);

const [privateKeyPem, sessionSecret, prototypePassword, payApiKey, payWebhookSecret] = await Promise.all([
  loadPrivateKey().then(toPkcs8),
  loadSessionSecret(),
  loadPrototypePassword(),
  optionalSecret("PAY_API_KEY_SECRET_ARN", "PAY_API_KEY"),
  optionalSecret("PAY_WEBHOOK_SECRET_ARN", "PAY_WEBHOOK_SECRET"),
]);

// BASE_URL wins; on Render the service's public https address is provided automatically.
const baseUrl = (process.env.BASE_URL ?? process.env.RENDER_EXTERNAL_URL ?? "").replace(/\/$/, "");
if (!baseUrl) throw new Error("Missing required environment variable BASE_URL");
const isHttps = baseUrl.startsWith("https://");

const prototypeUser = process.env.PROTOTYPE_USERNAME;
if (isHttps && !(prototypeUser && prototypePassword) && process.env.ALLOW_PUBLIC !== "true") {
  throw new Error(
    "Refusing to start on a public https address without PROTOTYPE_USERNAME and PROTOTYPE_PASSWORD " +
      "(set ALLOW_PUBLIC=true to override deliberately)."
  );
}
if (isHttps && sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters when hosted");

const allowInsecureHttp = process.env.ALLOW_INSECURE_HTTP === "true";
const internalAuth = process.env.INTERNAL_AUTH ?? "iam";
if (internalAuth !== "iam" && internalAuth !== "none") throw new Error("INTERNAL_AUTH must be iam or none");
if (onLambda && (internalAuth !== "iam" || allowInsecureHttp)) {
  throw new Error("INTERNAL_AUTH=none and ALLOW_INSECURE_HTTP=true are local-only settings");
}

const envName = process.env.ENV_NAME ?? "local";

// GOV.UK Pay: on when PAY_API_URL is set. The real API is https://publicapi.payments.service.gov.uk;
// locally it is the stub (scripts/pay-stub.mjs). Only test keys belong in this experiment.
function payConfig() {
  const apiUrl = (process.env.PAY_API_URL ?? "").replace(/\/$/, "");
  if (!apiUrl) return null;
  // A Pay problem must never stop the identity service starting: switch payments off and say why.
  const off = (reason) => {
    console.error(JSON.stringify({ level: "error", msg: `GOV.UK Pay switched off: ${reason}` }));
    return null;
  };
  if (!payApiKey) return off("PAY_API_URL is set but PAY_API_KEY (or PAY_API_KEY_SECRET_ARN) is not");
  if (payApiKey.startsWith("api_live_")) return off("a live API key was given; this experiment takes test keys only");
  if (!URL.canParse(apiUrl)) return off("PAY_API_URL is not a URL");
  const real = new URL(apiUrl).hostname.endsWith("payments.service.gov.uk");
  return {
    apiUrl,
    apiKey: payApiKey,
    webhookSecret: payWebhookSecret ?? null,
    // Where Pay's own payment pages are. The form that starts a payment redirects there, so the
    // Content Security Policy's form-action has to allow it.
    frontendOrigin: process.env.PAY_FRONTEND_ORIGIN ?? (real ? "https://card.payments.service.gov.uk" : new URL(apiUrl).origin),
    real,
  };
}

// Must match EXACTLY one of the URLs registered for the client in the admin tool.
const redirectUri = process.env.OIDC_REDIRECT_URI ?? `${baseUrl}/oidc/authorization-code/callback`;
const postLogoutRedirectUri = process.env.OIDC_POST_LOGOUT_REDIRECT_URI ?? `${baseUrl}/signed-out`;

export const config = {
  envName,
  // What the user-facing pages call the service, and where users manage their One Login.
  serviceName: process.env.SERVICE_NAME ?? "Assent",
  accountUrl: process.env.ONE_LOGIN_ACCOUNT_URL ?? "https://home.integration.account.gov.uk/",
  port: Number(process.env.PORT ?? 8080),
  baseUrl,
  isHttps,
  // Optional password on the whole prototype (HTTP basic auth). Required when hosted.
  basicAuth: prototypeUser && prototypePassword ? { user: prototypeUser, pass: prototypePassword } : null,
  redirectUri,
  postLogoutRedirectUri,
  // ES256 is One Login's default; RS256 only if the client config says so.
  idTokenAlg: process.env.OIDC_ID_TOKEN_ALG ?? "ES256",
  sessionSecret,
  issuer: required("OIDC_ISSUER"),
  clientId: required("OIDC_CLIENT_ID"),
  privateKeyPem,
  scopes: process.env.OIDC_SCOPES ?? "openid email",
  ivIssuer: required("IV_ISSUER"),
  ivDidUri: required("IV_DID_URI"),
  allowInsecureHttp,
  // Exact URLs (origin + path, no query) the front end may ask us to send users back to.
  frontendReturnUrls: (process.env.FRONTEND_RETURN_URLS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  // "iam": /internal/* must have been authorised by API Gateway IAM (SigV4). "none": local dev only.
  internalAuth,
  // One Login returns 403 if User-Agent is missing; identify ourselves consistently.
  userAgent: `govuk-one-login-experiment/0.2.0 (${envName}; ${baseUrl})`,
  pay: payConfig(),
};

// Routes are derived from the registered URLs so they can never drift apart.
export const paths = {
  callback: new URL(redirectUri).pathname,
  signedOut: new URL(postLogoutRedirectUri).pathname,
};
