data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  name       = "${var.project}-${var.env}"
  account_id = data.aws_caller_identity.current.account_id
  region     = data.aws_region.current.region

  app_url = aws_apigatewayv2_api.app.api_endpoint # https://<id>.execute-api.<region>.amazonaws.com
  sim_url = var.use_simulator ? aws_apigatewayv2_api.simulator[0].api_endpoint : ""

  # With the simulator, every One Login setting is derived from its URL (matches the
  # simulator's own rules: issuer = URL + "/", DID = did:web:<host>).
  oidc_issuer    = var.use_simulator ? "${local.sim_url}/" : var.oidc_issuer
  oidc_client_id = var.use_simulator ? "${local.name}-client" : var.oidc_client_id
  iv_issuer      = var.use_simulator ? "${local.sim_url}/" : var.iv_issuer
  iv_did_uri     = var.use_simulator ? "did:web:${replace(local.sim_url, "https://", "")}" : var.iv_did_uri

  callback_url   = "${local.app_url}/oidc/authorization-code/callback"
  signed_out_url = "${local.app_url}/signed-out"
}

check "real_one_login_settings" {
  assert {
    condition     = var.use_simulator || (var.oidc_issuer != "" && var.oidc_client_id != "" && var.iv_issuer != "" && var.iv_did_uri != "")
    error_message = "Without the simulator, set oidc_issuer, oidc_client_id, iv_issuer and iv_did_uri."
  }
}
