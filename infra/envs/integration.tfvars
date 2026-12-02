# integration: app against REAL GOV.UK One Login integration. Deployed by hand (approval).
# Before the first deploy, register the client in https://admin.sign-in.service.gov.uk with the
# callback_url / post_logout_redirect_url / rp_public_key_pem outputs, then set the client ID.
env                  = "integration"
use_simulator        = false
oidc_issuer          = "https://oidc.integration.account.gov.uk/"
oidc_client_id       = "REPLACE-WITH-CLIENT-ID-FROM-ADMIN-TOOL"
iv_issuer            = "https://identity.integration.account.gov.uk/"
iv_did_uri           = "did:web:identity.integration.account.gov.uk"
frontend_return_urls = []
