// Thin wrapper around openid-client that applies the GOV.UK One Login specifics
// from the technical documentation. Guide step references are in comments.
import * as client from "openid-client";
import { createRemoteJWKSet, importPKCS8, jwtVerify } from "jose";
import { config } from "./config.js";

// Cached JWKS; jose re-fetches automatically when it sees an unknown kid (key rotation).
let jwks;
function getJwks(cfg) {
  jwks ??= createRemoteJWKSet(new URL(cfg.serverMetadata().jwks_uri), {
    headers: { "user-agent": config.userAgent },
    cacheMaxAge: 60 * 60 * 1000,
  });
  return jwks;
}

export const CLAIMS = {
  coreIdentity: "https://vocab.account.gov.uk/v1/coreIdentityJWT",
  address: "https://vocab.account.gov.uk/v1/address",
  returnCode: "https://vocab.account.gov.uk/v1/returnCode",
};

// Journeys. Docs recommend two separate requests: authenticate first (Cl.Cm),
// then a second request for identity (Cl.Cm.P2) with a claims request.
export const JOURNEYS = {
  auth: { vtr: "Cl.Cm" },
  identity: {
    vtr: "Cl.Cm.P2",
    claims: {
      userinfo: {
        [CLAIMS.coreIdentity]: null,
        [CLAIMS.address]: null,
        [CLAIMS.returnCode]: null,
      },
    },
  },
};

const userAgentFetch = (url, options = {}) => {
  const headers = new Headers(options.headers);
  headers.set("user-agent", config.userAgent);
  return fetch(url, { ...options, headers });
};

let oidcConfig;

// Step 6: discovery. openid-client caches this Configuration for the process
// lifetime, which satisfies "cache the discovery document".
export async function getOidcConfig() {
  if (oidcConfig) return oidcConfig;
  const privateKey = await importPKCS8(config.privateKeyPem, "RS256");
  const options = { [client.customFetch]: userAgentFetch };
  if (config.allowInsecureHttp) options.execute = [client.allowInsecureRequests];

  oidcConfig = await client.discovery(
    new URL(config.issuer),
    config.clientId,
    // One Login signs ID tokens with ES256 by default (RS256 only if configured).
    // openid-client accepts any algorithm One Login advertises; the explicit jwtVerify in
    // handleCallback then enforces the one chosen (env default, or Journey settings).
    {},
    // Token endpoint auth: private_key_jwt. Builds the client_assertion with
    // iss=sub=client_id, aud, jti, iat, exp as the docs require.
    client.PrivateKeyJwt(privateKey),
    options
  );
  oidcConfig[client.customFetch] = userAgentFetch;
  return oidcConfig;
}

// The fixed request used by the developer view and the front-end handoff.
export function defaultRequest(journeyName) {
  const journey = JOURNEYS[journeyName];
  return { journey: journeyName, scope: config.scopes, vtr: journey.vtr, claims: journey.claims, uiLocales: "en" };
}

// Step 7: build the /authorize URL. Returns the values we must keep in session.
// request: { journey, scope, vtr, claims?, uiLocales?, pkce?, idTokenAlg? } (see settings.js)
export async function buildAuthorizeUrl(request) {
  const cfg = await getOidcConfig();
  const state = client.randomState();
  const nonce = client.randomNonce();
  const params = {
    response_type: "code",
    scope: request.scope,
    redirect_uri: config.redirectUri,
    state,
    nonce,
    vtr: JSON.stringify([request.vtr]),
  };
  if (request.uiLocales) params.ui_locales = request.uiLocales;
  if (request.claims) params.claims = JSON.stringify(request.claims);
  let codeVerifier;
  if (request.pkce) {
    // Needed if the client's configuration enforces PKCE. One Login supports S256 only.
    codeVerifier = client.randomPKCECodeVerifier();
    params.code_challenge = await client.calculatePKCECodeChallenge(codeVerifier);
    params.code_challenge_method = "S256";
  }
  const url = client.buildAuthorizationUrl(cfg, params);
  return {
    url: url.href,
    state,
    nonce,
    vtr: request.vtr,
    journey: request.journey,
    codeVerifier,
    idTokenAlg: request.idTokenAlg ?? config.idTokenAlg,
    params: { ...params, state: "(random)", nonce: "(random)", code_challenge: params.code_challenge && "(PKCE)" },
  };
}

// Steps 8-9: exchange the code and validate the ID token.
// openid-client checks state, iss, aud, exp, signature (via jwks_uri + kid),
// alg, and nonce. We add the One Login-specific `vot` check.
export async function handleCallback(currentUrl, pending) {
  const cfg = await getOidcConfig();
  const tokens = await client.authorizationCodeGrant(cfg, currentUrl, {
    expectedState: pending.state,
    expectedNonce: pending.nonce,
    pkceCodeVerifier: pending.codeVerifier,
    idTokenExpected: true,
  });
  const idClaims = tokens.claims();

  // openid-client deliberately skips ID token SIGNATURE checks for tokens received
  // directly from the token endpoint (allowed by OIDC Core 3.1.3.7). One Login's docs
  // say you MUST verify it, so do it explicitly against jwks_uri, selecting the key by kid.
  await jwtVerify(tokens.id_token, getJwks(cfg), {
    // The algorithm set for the client in the admin tool ("ID token signing algorithm").
    algorithms: [pending.idTokenAlg ?? config.idTokenAlg],
    issuer: cfg.serverMetadata().issuer,
    audience: config.clientId,
  });

  const requestedCredential = pending.vtr.split(".").filter((v) => v.startsWith("C")).join(".");
  if (idClaims.vot !== requestedCredential) {
    throw new Error(`ID token vot "${idClaims.vot}" does not match requested "${requestedCredential}"`);
  }

  // Step 10: /userinfo - sub must match the ID token sub.
  const userinfo = await client.fetchUserInfo(cfg, tokens.access_token, idClaims.sub);
  return { tokens, idClaims, userinfo };
}

// Step 12: RP-initiated logout. id_token_hint is required when using post_logout_redirect_uri.
export async function buildLogoutUrl(idToken, state) {
  const cfg = await getOidcConfig();
  return client.buildEndSessionUrl(cfg, {
    id_token_hint: idToken,
    post_logout_redirect_uri: config.postLogoutRedirectUri,
    state,
  }).href;
}
