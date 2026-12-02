# ---------- GOV.UK One Login simulator (dev only, use_simulator = true) ----------
# The official simulator image + Lambda Web Adapter (infra/simulator/Dockerfile).
# It is configured exactly like a client registration in the One Login admin tool.

resource "aws_iam_role" "simulator" {
  count = var.use_simulator ? 1 : 0
  name  = "${local.name}-simulator"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}
resource "aws_iam_role_policy" "simulator" {
  count = var.use_simulator ? 1 : 0
  role  = aws_iam_role.simulator[0].id
  name  = "logs"
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.simulator[0].arn}:*" }]
  })
}
resource "aws_cloudwatch_log_group" "simulator" {
  count             = var.use_simulator ? 1 : 0
  name              = "/aws/lambda/${local.name}-simulator"
  retention_in_days = 14
}

resource "aws_lambda_function" "simulator" {
  count         = var.use_simulator ? 1 : 0
  function_name = "${local.name}-simulator"
  description   = "GOV.UK One Login simulator for ${var.env} (not real One Login)"
  role          = aws_iam_role.simulator[0].arn
  package_type  = "Image"
  image_uri     = var.simulator_image_uri
  architectures = ["x86_64"]
  memory_size   = 1024
  timeout       = 29
  # Single copy: auth codes live in memory between /authorize and /token.
  reserved_concurrent_executions = var.simulator_reserved_concurrency

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.simulator[0].name
  }
  environment {
    variables = {
      AWS_LWA_PORT                    = "3000"
      AWS_LWA_READINESS_CHECK_PATH    = "/.well-known/openid-configuration"
      SIMULATOR_URL                   = local.sim_url
      CLIENT_ID                       = local.oidc_client_id
      PUBLIC_KEY                      = tls_private_key.rp.public_key_pem
      REDIRECT_URLS                   = local.callback_url
      POST_LOGOUT_REDIRECT_URLS       = local.signed_out_url
      SCOPES                          = replace(var.oidc_scopes, " ", ",")
      CLAIMS                          = "https://vocab.account.gov.uk/v1/coreIdentityJWT,https://vocab.account.gov.uk/v1/address,https://vocab.account.gov.uk/v1/returnCode"
      IDENTITY_VERIFICATION_SUPPORTED = "true"
      CLIENT_LOCS                     = "P0,P2"
      ID_TOKEN_SIGNING_ALGORITHM      = "ES256"
      INTERACTIVE_MODE                = "false"
    }
  }
  depends_on = [aws_iam_role_policy.simulator]
}

resource "aws_apigatewayv2_api" "simulator" {
  count         = var.use_simulator ? 1 : 0
  name          = "${local.name}-simulator"
  protocol_type = "HTTP"
  description   = "GOV.UK One Login simulator (${var.env})"
}
resource "aws_apigatewayv2_integration" "simulator" {
  count                  = var.use_simulator ? 1 : 0
  api_id                 = aws_apigatewayv2_api.simulator[0].id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.simulator[0].invoke_arn
  payload_format_version = "2.0"
}
resource "aws_apigatewayv2_route" "simulator_default" {
  count     = var.use_simulator ? 1 : 0
  api_id    = aws_apigatewayv2_api.simulator[0].id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.simulator[0].id}"
}
# The simulator's /config endpoint reconfigures it (e.g. injects bad tokens). Lock it
# behind IAM so nobody on the internet can tamper with the dev environment.
resource "aws_apigatewayv2_route" "simulator_config" {
  count              = var.use_simulator ? 1 : 0
  api_id             = aws_apigatewayv2_api.simulator[0].id
  route_key          = "ANY /config"
  target             = "integrations/${aws_apigatewayv2_integration.simulator[0].id}"
  authorization_type = "AWS_IAM"
}
resource "aws_apigatewayv2_stage" "simulator" {
  count       = var.use_simulator ? 1 : 0
  api_id      = aws_apigatewayv2_api.simulator[0].id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = 20
    throttling_rate_limit  = 10
  }
}
resource "aws_lambda_permission" "simulator_apigw" {
  count         = var.use_simulator ? 1 : 0
  statement_id  = "AllowApiGateway"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.simulator[0].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.simulator[0].execution_arn}/*"
}
