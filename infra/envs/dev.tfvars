# dev: the app against the REAL GOV.UK One Login integration environment, using the "assent"
# client from the admin tool. Deployed automatically on every push to main.
# After the first deploy, register the URLs and public key shown on the workflow run's summary
# page on assent in https://admin.sign-in.service.gov.uk (see docs/AWS-DEPLOYMENT.md).
# Set use_simulator = true (and remove the oidc_/iv_ lines) to go back to the hosted simulator.
env            = "dev"
use_simulator  = false
oidc_issuer    = "https://oidc.integration.account.gov.uk/"
oidc_client_id = "Gvm_BfObaUztxJi4DaPnjYtm1Fg"
iv_issuer      = "https://identity.integration.account.gov.uk/"
iv_did_uri     = "did:web:identity.integration.account.gov.uk"
# localhost:9090 lets test/handoff.mjs act as the front end against the deployed service.
frontend_return_urls = [
  "http://localhost:9090/auth/callback",
  "http://localhost:9090/signed-out",
]
# alert_emails is passed by deploy.sh from the ALERT_EMAILS variable, so addresses stay out of git.
