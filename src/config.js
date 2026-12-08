import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

// Private key: on a host, put the PEM in the OIDC_PRIVATE_KEY secret (real line breaks or
// literal "\n" both work). Locally, point OIDC_PRIVATE_KEY_FILE at a file in ./keys.
function loadPrivateKey() {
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
const privateKeyPem = loadPrivateKey();

// BASE_URL wins; on Render the service's public https address is provided automatically.
const baseUrl = (process.env.BASE_URL ?? process.env.RENDER_EXTERNAL_URL ?? "").replace(/\/$/, "");
if (!baseUrl) throw new Error("Missing required environment variable BASE_URL");
const isHttps = baseUrl.startsWith("https://");

const prototypeUser = process.env.PROTOTYPE_USERNAME;
const prototypePassword = process.env.PROTOTYPE_PASSWORD;
if (isHttps && !(prototypeUser && prototypePassword) && process.env.ALLOW_PUBLIC !== "true") {
  throw new Error(
    "Refusing to start on a public https address without PROTOTYPE_USERNAME and PROTOTYPE_PASSWORD " +
      "(set ALLOW_PUBLIC=true to override deliberately)."
  );
}
const sessionSecret = required("SESSION_SECRET");
if (isHttps && sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters when hosted");
// Must match EXACTLY one of the URLs registered for the client in the admin tool.
const redirectUri = process.env.OIDC_REDIRECT_URI ?? `${baseUrl}/oidc/authorization-code/callback`;
const postLogoutRedirectUri = process.env.OIDC_POST_LOGOUT_REDIRECT_URI ?? `${baseUrl}/signed-out`;

export const config = {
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
  allowInsecureHttp: process.env.ALLOW_INSECURE_HTTP === "true",
  // One Login returns 403 if User-Agent is missing; identify ourselves consistently.
  userAgent: `govuk-one-login-experiment/0.1.0 (${baseUrl})`,
};

// Routes are derived from the registered URLs so they can never drift apart.
export const paths = {
  callback: new URL(redirectUri).pathname,
  signedOut: new URL(postLogoutRedirectUri).pathname,
};
