# ---------- The relying-party app: Node 22 on Lambda, behind an HTTP API ----------

resource "aws_iam_role" "app" {
  name = "${local.name}-app"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}
resource "aws_iam_role_policy" "app" {
  role = aws_iam_role.app.id
  name = "app"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.app.arn}:*" },
      { Effect = "Allow", Action = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"], Resource = "*" },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.app.arn
      },
      {
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = [aws_secretsmanager_secret.rp_private_key.arn, aws_secretsmanager_secret.session.arn, aws_secretsmanager_secret.prototype_password.arn]
      }
    ]
  })
}

# Created here (not by Lambda on first run) so `terraform destroy` removes it too.
resource "aws_cloudwatch_log_group" "app" {
  name              = "/aws/lambda/${local.name}-app"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "app" {
  function_name    = "${local.name}-app"
  description      = "GOV.UK One Login relying party (${var.env})"
  role             = aws_iam_role.app.arn
  filename         = var.app_zip
  source_code_hash = filebase64sha256(var.app_zip)
  runtime          = "nodejs22.x"
  handler          = "run.sh"
  architectures    = ["arm64"]
  memory_size      = 512
  timeout          = 29 # API Gateway gives up at 30 s
  publish          = true
  layers           = ["arn:aws:lambda:${local.region}:753240598075:layer:LambdaAdapterLayerArm64:${var.lambda_adapter_layer_version}"]

  logging_config {
    log_format = "Text" # the app already writes one JSON object per line
    log_group  = aws_cloudwatch_log_group.app.name
  }
  tracing_config { mode = "Active" }

  environment {
    variables = merge({
      # Lambda Web Adapter: run run.sh, wait for /healthz, forward requests to :8080
      AWS_LAMBDA_EXEC_WRAPPER                = "/opt/bootstrap"
      AWS_LWA_PORT                           = "8080"
      AWS_LWA_READINESS_CHECK_PATH           = "/healthz"
      AWS_LWA_READINESS_CHECK_HEALTHY_STATUS = "200"
      PORT                                   = "8080"
      NODE_ENV                               = "production"

      ENV_NAME                    = var.env
      BASE_URL                    = local.app_url
      OIDC_ISSUER                 = local.oidc_issuer
      OIDC_CLIENT_ID              = local.oidc_client_id
      OIDC_SCOPES                 = var.oidc_scopes
      IV_ISSUER                   = local.iv_issuer
      IV_DID_URI                  = local.iv_did_uri
      OIDC_PRIVATE_KEY_SECRET_ARN = aws_secretsmanager_secret.rp_private_key.arn
      SESSION_SECRET_ARN          = aws_secretsmanager_secret.session.arn
      TABLE_NAME                  = aws_dynamodb_table.app.name
      FRONTEND_RETURN_URLS        = join(",", var.frontend_return_urls)
      INTERNAL_AUTH               = "iam"
      }, var.require_prototype_password ? {
      PROTOTYPE_USERNAME            = var.prototype_username
      PROTOTYPE_PASSWORD_SECRET_ARN = aws_secretsmanager_secret.prototype_password.arn
      } : {
      ALLOW_PUBLIC = "true" # deliberately public: no password on the prototype
    })
  }
  depends_on = [aws_iam_role_policy.app, aws_secretsmanager_secret_version.rp_private_key, aws_secretsmanager_secret_version.session, aws_secretsmanager_secret_version.prototype_password]
}

# API Gateway calls the "live" alias. The pipeline can roll back instantly by pointing
# the alias at the previous version (see .github/workflows/deploy.yml).
resource "aws_lambda_alias" "app_live" {
  name             = "live"
  function_name    = aws_lambda_function.app.function_name
  function_version = aws_lambda_function.app.version
}

resource "aws_apigatewayv2_api" "app" {
  name          = "${local.name}-app"
  protocol_type = "HTTP"
  description   = "Public entry point for the relying party; /internal/* requires AWS SigV4 (IAM)"
}
resource "aws_apigatewayv2_integration" "app" {
  api_id                 = aws_apigatewayv2_api.app.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_alias.app_live.invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 29000
}
resource "aws_apigatewayv2_route" "app_default" {
  api_id    = aws_apigatewayv2_api.app.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.app.id}"
}
# Service-to-service API: API Gateway rejects any request without a valid SigV4 signature
# from a principal allowed execute-api:Invoke on this route.
resource "aws_apigatewayv2_route" "app_internal" {
  api_id             = aws_apigatewayv2_api.app.id
  route_key          = "ANY /internal/{proxy+}"
  target             = "integrations/${aws_apigatewayv2_integration.app.id}"
  authorization_type = "AWS_IAM"
}

resource "aws_cloudwatch_log_group" "app_access" {
  name              = "/aws/apigateway/${local.name}-app"
  retention_in_days = var.log_retention_days
}
resource "aws_apigatewayv2_stage" "app" {
  api_id      = aws_apigatewayv2_api.app.id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit   = 100
    throttling_rate_limit    = 50
    detailed_metrics_enabled = true
  }
  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.app_access.arn
    # No path: it would record people's personal invitation links, and API Gateway can't hide part
    # of it. The app's own log has the path (links hidden) under the same requestId.
    format = jsonencode({
      requestId        = "$context.requestId", ip = "$context.identity.sourceIp", method = "$context.httpMethod",
      routeKey         = "$context.routeKey", status = "$context.status",
      latencyMs        = "$context.responseLatency", integrationStatus = "$context.integrationStatus",
      integrationError = "$context.integrationErrorMessage", iamCaller = "$context.identity.userArn",
      userAgent        = "$context.identity.userAgent"
    })
  }
}

resource "aws_lambda_permission" "app_apigw" {
  statement_id  = "AllowApiGateway"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.app.function_name
  qualifier     = aws_lambda_alias.app_live.name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.app.execution_arn}/*"
}
