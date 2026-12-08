import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Two ways to run:
//  - locally: values from an --env-file, private key from ./keys
//  - on AWS Lambda: secrets fetched from Secrets Manager at cold start (never in env vars)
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

async function loadPrivateKey() {
  if (process.env.OIDC_PRIVATE_KEY_SECRET_ARN) return readSecret(process.env.OIDC_PRIVATE_KEY_SECRET_ARN);
  const file = resolve(required("OIDC_PRIVATE_KEY_FILE"));
  try {
    return readFileSync(file, "utf8");
  } catch {
    throw new Error(
      `Private key not found at ${file}. Run \`npm run keys\` (simulator) or ` +
        "`bash scripts/generate-keys.sh integration` first."
    );
  }
}

async function loadSessionSecret() {
  if (process.env.SESSION_SECRET_ARN) return readSecret(process.env.SESSION_SECRET_ARN);
  return required("SESSION_SECRET");
}

const [privateKeyPem, sessionSecret] = await Promise.all([loadPrivateKey(), loadSessionSecret()]);

const allowInsecureHttp = process.env.ALLOW_INSECURE_HTTP === "true";
const internalAuth = process.env.INTERNAL_AUTH ?? "iam";
if (internalAuth !== "iam" && internalAuth !== "none") throw new Error("INTERNAL_AUTH must be iam or none");
if (onLambda && (internalAuth !== "iam" || allowInsecureHttp)) {
  throw new Error("INTERNAL_AUTH=none and ALLOW_INSECURE_HTTP=true are local-only settings");
}

const envName = process.env.ENV_NAME ?? "local";

const baseUrl = required("BASE_URL").replace(/\/$/, "");
// Must match EXACTLY one of the URLs registered for the client in the admin tool.
const redirectUri = process.env.OIDC_REDIRECT_URI ?? `${baseUrl}/oidc/authorization-code/callback`;
const postLogoutRedirectUri = process.env.OIDC_POST_LOGOUT_REDIRECT_URI ?? `${baseUrl}/signed-out`;

export const config = {
  envName,
  port: Number(process.env.PORT ?? 8080),
  baseUrl,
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
  userAgent: `govuk-one-login-experiment/0.2.0 (${envName})`,
};

// Routes are derived from the registered URLs so they can never drift apart.
export const paths = {
  callback: new URL(redirectUri).pathname,
  signedOut: new URL(postLogoutRedirectUri).pathname,
};
