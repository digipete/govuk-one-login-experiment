# Offline check of the whole stack (no AWS account needed):  terraform test
# Mocks the AWS API, then plans and applies both environment shapes in memory.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_region" {
    defaults = { region = "eu-west-2" }
  }
  mock_resource "aws_apigatewayv2_api" {
    defaults = {
      api_endpoint  = "https://abc123.execute-api.eu-west-2.amazonaws.com"
      execution_arn = "arn:aws:execute-api:eu-west-2:123456789012:abc123"
    }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:eu-west-2:123456789012:function:mock", version = "1" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/mock" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-west-2:123456789012:log-group:mock" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:eu-west-2:123456789012:mock" }
  }
  mock_resource "aws_cloudwatch_metric_alarm" {
    defaults = { arn = "arn:aws:cloudwatch:eu-west-2:123456789012:alarm:mock" }
  }
  mock_resource "aws_dynamodb_table" {
    defaults = { arn = "arn:aws:dynamodb:eu-west-2:123456789012:table/mock" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-west-2:123456789012:secret:mock" }
  }
  mock_resource "aws_lambda_alias" {
    defaults = { invoke_arn = "arn:aws:apigateway:eu-west-2:lambda:path/2015-03-31/functions/mock/invocations" }
  }
  mock_resource "aws_cloudwatch_event_rule" {
    defaults = { arn = "arn:aws:events:eu-west-2:123456789012:rule/mock" }
  }
}

variables {
  app_zip = "../../dist/app.zip"
}

run "dev_with_simulator" {
  command = apply
  variables {
    env                 = "dev"
    use_simulator       = true
    simulator_image_uri = "123456789012.dkr.ecr.eu-west-2.amazonaws.com/govuk-ol-simulator@sha256:0000"
    alert_emails        = ["alerts@example.com"]
  }
  assert {
    condition     = output.oidc_issuer == "https://abc123.execute-api.eu-west-2.amazonaws.com/"
    error_message = "issuer must be the simulator URL plus /"
  }
  assert {
    condition     = aws_lambda_function.app.environment[0].variables.IV_DID_URI == "did:web:abc123.execute-api.eu-west-2.amazonaws.com"
    error_message = "DID must be did:web:<simulator host>"
  }
  assert {
    condition     = aws_lambda_function.simulator[0].environment[0].variables.REDIRECT_URLS == output.callback_url
    error_message = "simulator must allow the app callback"
  }
  assert {
    condition     = aws_apigatewayv2_route.app_internal.authorization_type == "AWS_IAM"
    error_message = "internal API must require IAM"
  }
  assert {
    condition     = !strcontains(aws_apigatewayv2_stage.app.access_log_settings[0].format, "$context.path")
    error_message = "the access log must not record paths: they contain personal invitation links"
  }
  assert {
    condition     = length(aws_cloudwatch_metric_alarm.this) == 8
    error_message = "expected 8 alarms with the simulator"
  }
  assert {
    condition     = aws_lambda_function.app.environment[0].variables.PROTOTYPE_USERNAME == "prototype" && !contains(keys(aws_lambda_function.app.environment[0].variables), "ALLOW_PUBLIC")
    error_message = "the prototype must be password-protected by default"
  }
}

run "deliberately_public" {
  command = plan
  variables {
    env                        = "dev"
    use_simulator              = true
    simulator_image_uri        = "123456789012.dkr.ecr.eu-west-2.amazonaws.com/govuk-ol-simulator@sha256:0000"
    require_prototype_password = false
  }
  assert {
    condition     = aws_lambda_function.app.environment[0].variables.ALLOW_PUBLIC == "true" && !contains(keys(aws_lambda_function.app.environment[0].variables), "PROTOTYPE_USERNAME")
    error_message = "require_prototype_password=false must set ALLOW_PUBLIC and drop the password"
  }
}

run "integration_real_one_login" {
  command = apply
  variables {
    env            = "integration"
    use_simulator  = false
    oidc_issuer    = "https://oidc.integration.account.gov.uk/"
    oidc_client_id = "client-123"
    iv_issuer      = "https://identity.integration.account.gov.uk/"
    iv_did_uri     = "did:web:identity.integration.account.gov.uk"
  }
  assert {
    condition     = length(aws_lambda_function.simulator) == 0
    error_message = "no simulator outside dev"
  }
  assert {
    condition     = aws_lambda_function.app.environment[0].variables.OIDC_ISSUER == "https://oidc.integration.account.gov.uk/"
    error_message = "app must use real One Login"
  }
}
