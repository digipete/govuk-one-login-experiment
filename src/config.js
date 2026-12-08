import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

const privateKeyFile = resolve(required("OIDC_PRIVATE_KEY_FILE"));
let privateKeyPem;
try {
  privateKeyPem = readFileSync(privateKeyFile, "utf8");
} catch {
  throw new Error(
    `Private key not found at ${privateKeyFile}. Run \`npm run keys\` (simulator) or ` +
      "`bash scripts/generate-keys.sh integration` first."
  );
}

const baseUrl = required("BASE_URL").replace(/\/$/, "");
// Must match EXACTLY one of the URLs registered for the client in the admin tool.
const redirectUri = process.env.OIDC_REDIRECT_URI ?? `${baseUrl}/oidc/authorization-code/callback`;
const postLogoutRedirectUri = process.env.OIDC_POST_LOGOUT_REDIRECT_URI ?? `${baseUrl}/signed-out`;

export const config = {
  port: Number(process.env.PORT ?? 8080),
  baseUrl,
  redirectUri,
  postLogoutRedirectUri,
  // ES256 is One Login's default; RS256 only if the client config says so.
  idTokenAlg: process.env.OIDC_ID_TOKEN_ALG ?? "ES256",
  sessionSecret: required("SESSION_SECRET"),
  issuer: required("OIDC_ISSUER"),
  clientId: required("OIDC_CLIENT_ID"),
  privateKeyPem,
  scopes: process.env.OIDC_SCOPES ?? "openid email",
  ivIssuer: required("IV_ISSUER"),
  ivDidUri: required("IV_DID_URI"),
  allowInsecureHttp: process.env.ALLOW_INSECURE_HTTP === "true",
  // One Login returns 403 if User-Agent is missing; identify ourselves consistently.
  userAgent: "govuk-one-login-experiment/0.1.0 (local experiment)",
};

// Routes are derived from the registered URLs so they can never drift apart.
export const paths = {
  callback: new URL(redirectUri).pathname,
  signedOut: new URL(postLogoutRedirectUri).pathname,
};
