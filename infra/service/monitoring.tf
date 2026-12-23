# ---------- Alerting, health checks, dashboard, saved log queries ----------

resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
}
resource "aws_sns_topic_subscription" "alert_email" {
  for_each  = toset(var.alert_emails)
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = each.value # AWS emails a confirmation link; alerts only arrive after it is clicked
}

# ----- Scheduled health check -----
data "archive_file" "healthcheck" {
  type        = "zip"
  source_file = "${path.module}/healthcheck/index.mjs"
  output_path = "${path.module}/.build/healthcheck.zip"
}
resource "aws_iam_role" "healthcheck" {
  name = "${local.name}-healthcheck"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}
resource "aws_iam_role_policy" "healthcheck" {
  role = aws_iam_role.healthcheck.id
  name = "logs"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.healthcheck.arn}:*" },
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = aws_secretsmanager_secret.prototype_password.arn }
    ]
  })
}
resource "aws_cloudwatch_log_group" "healthcheck" {
  name              = "/aws/lambda/${local.name}-healthcheck"
  retention_in_days = 14
}
resource "aws_lambda_function" "healthcheck" {
  function_name    = "${local.name}-healthcheck"
  description      = "Probes ${local.app_url} every 5 minutes"
  role             = aws_iam_role.healthcheck.arn
  filename         = data.archive_file.healthcheck.output_path
  source_code_hash = data.archive_file.healthcheck.output_base64sha256
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  architectures    = ["arm64"]
  timeout          = 20
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.healthcheck.name
  }
  environment {
    variables = merge(
      { APP_URL = local.app_url, OIDC_ISSUER = local.oidc_issuer, ENV_NAME = var.env },
      var.require_prototype_password ? {
        PROTOTYPE_USERNAME            = var.prototype_username
        PROTOTYPE_PASSWORD_SECRET_ARN = aws_secretsmanager_secret.prototype_password.arn
      } : {}
    )
  }
  depends_on = [aws_iam_role_policy.healthcheck]
}
resource "aws_cloudwatch_event_rule" "healthcheck" {
  name                = "${local.name}-healthcheck"
  description         = "Run the health check every 5 minutes"
  schedule_expression = "rate(5 minutes)"
}
resource "aws_cloudwatch_event_target" "healthcheck" {
  rule = aws_cloudwatch_event_rule.healthcheck.name
  arn  = aws_lambda_function.healthcheck.arn
}
resource "aws_lambda_permission" "healthcheck_events" {
  statement_id  = "AllowEventBridge"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.healthcheck.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.healthcheck.arn
}

# ----- Alarms (each one is explained in docs/RUNBOOK.md) -----
locals {
  alarm_actions = [aws_sns_topic.alerts.arn]
  alarms = merge(
    {
      "health-check-failing" = {
        description = "Scheduled health check failed twice in a row: users probably cannot sign in. Runbook: #health-check-failing"
        namespace   = "GovukOneLoginRp", metric = "HealthCheckSucceeded", stat = "Minimum", dims = { Environment = var.env }
        period      = 300, evaluation = 2, datapoints = 2, threshold = 1, op = "LessThanThreshold", missing = "breaching"
      }
      "app-5xx" = {
        description = "3+ server errors from the app in 5 minutes. Runbook: #app-5xx"
        namespace   = "AWS/ApiGateway", metric = "5xx", stat = "Sum", dims = { ApiId = aws_apigatewayv2_api.app.id, Stage = "$default" }
        period      = 300, evaluation = 1, datapoints = 1, threshold = 3, op = "GreaterThanOrEqualToThreshold", missing = "notBreaching"
      }
      "app-lambda-errors" = {
        description = "The app Lambda crashed or timed out. Runbook: #app-lambda-errors"
        namespace   = "AWS/Lambda", metric = "Errors", stat = "Sum", dims = { FunctionName = aws_lambda_function.app.function_name }
        period      = 300, evaluation = 1, datapoints = 1, threshold = 1, op = "GreaterThanOrEqualToThreshold", missing = "notBreaching"
      }
      "app-throttled" = {
        description = "Lambda refused requests (concurrency limit). Runbook: #app-throttled"
        namespace   = "AWS/Lambda", metric = "Throttles", stat = "Sum", dims = { FunctionName = aws_lambda_function.app.function_name }
        period      = 300, evaluation = 1, datapoints = 1, threshold = 1, op = "GreaterThanOrEqualToThreshold", missing = "notBreaching"
      }
      "app-slow" = {
        description = "p95 app response time above 5 s for 15 minutes. Runbook: #app-slow"
        namespace   = "AWS/Lambda", metric = "Duration", stat = "p95", dims = { FunctionName = aws_lambda_function.app.function_name }
        period      = 300, evaluation = 3, datapoints = 3, threshold = 5000, op = "GreaterThanThreshold", missing = "notBreaching"
      }
      "tokens-rejected" = {
        description = "SECURITY SIGNAL: 3+ One Login responses failed validation in 15 minutes. Runbook: #tokens-rejected"
        namespace   = "GovukOneLoginRp", metric = "CallbackRejected", stat = "Sum", dims = { Environment = var.env }
        period      = 900, evaluation = 1, datapoints = 1, threshold = 3, op = "GreaterThanOrEqualToThreshold", missing = "notBreaching"
      }
      "handoff-rejected" = {
        description = "SECURITY SIGNAL: 10+ invalid handoff codes presented by the front end in 15 minutes. Runbook: #handoff-rejected"
        namespace   = "GovukOneLoginRp", metric = "HandoffRejected", stat = "Sum", dims = { Environment = var.env }
        period      = 900, evaluation = 1, datapoints = 1, threshold = 10, op = "GreaterThanOrEqualToThreshold", missing = "notBreaching"
      }
    },
    var.use_simulator ? {
      "simulator-errors" = {
        description = "The One Login simulator Lambda is failing. Runbook: #simulator-errors"
        namespace   = "AWS/Lambda", metric = "Errors", stat = "Sum", dims = { FunctionName = aws_lambda_function.simulator[0].function_name }
        period      = 300, evaluation = 1, datapoints = 1, threshold = 1, op = "GreaterThanOrEqualToThreshold", missing = "notBreaching"
      }
    } : {}
  )
}

resource "aws_cloudwatch_metric_alarm" "this" {
  for_each            = local.alarms
  alarm_name          = "${local.name}-${each.key}"
  alarm_description   = each.value.description
  namespace           = each.value.namespace
  metric_name         = each.value.metric
  dimensions          = each.value.dims
  statistic           = startswith(each.value.stat, "p") ? null : each.value.stat
  extended_statistic  = startswith(each.value.stat, "p") ? each.value.stat : null
  period              = each.value.period
  evaluation_periods  = each.value.evaluation
  datapoints_to_alarm = each.value.datapoints
  threshold           = each.value.threshold
  comparison_operator = each.value.op
  treat_missing_data  = each.value.missing
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# ----- Saved CloudWatch Logs Insights queries (Logs > Logs Insights > Saved queries) -----
locals {
  app_log_groups = [aws_cloudwatch_log_group.app.name, aws_cloudwatch_log_group.app_access.name]
  queries = {
    "1-errors" = {
      groups = [aws_cloudwatch_log_group.app.name]
      query  = "fields @timestamp, requestId, path, status, error\n| filter level = \"error\"\n| sort @timestamp desc\n| limit 100"
    }
    "2-trace-one-request" = {
      groups = local.app_log_groups
      query  = "fields @timestamp, @log, msg, path, status, error\n| filter requestId = \"PASTE-REQUEST-ID\"\n| sort @timestamp asc"
    }
    "3-security-rejections" = {
      groups = [aws_cloudwatch_log_group.app.name]
      query  = "fields @timestamp, msg, reason, error, caller, requestId\n| filter msg in [\"metric CallbackRejected\", \"metric HandoffRejected\", \"metric OneLoginError\"]\n| sort @timestamp desc\n| limit 200"
    }
    "4-slow-requests" = {
      groups = [aws_cloudwatch_log_group.app.name]
      query  = "fields @timestamp, method, path, status, ms, requestId\n| filter msg = \"request\" and ms > 2000\n| sort ms desc\n| limit 100"
    }
    "5-sign-ins-per-hour" = {
      groups = [aws_cloudwatch_log_group.app.name]
      query  = "filter msg = \"metric SignInCompleted\"\n| stats count() as signIns by bin(1h), journey"
    }
    "6-internal-api-callers" = {
      groups = [aws_cloudwatch_log_group.app_access.name]
      query  = "fields @timestamp, method, routeKey, status, iamCaller\n| filter routeKey like /internal/\n| stats count() by iamCaller, status"
    }
    "7-health-check-failures" = {
      groups = [aws_cloudwatch_log_group.healthcheck.name]
      query  = "fields @timestamp, results.0.name, results.0.error, results.1.name, results.1.error, results.2.name, results.2.error\n| filter HealthCheckSucceeded = 0\n| sort @timestamp desc"
    }
  }
}
resource "aws_cloudwatch_query_definition" "this" {
  for_each        = local.queries
  name            = "${local.name}/${each.key}"
  log_group_names = each.value.groups
  query_string    = each.value.query
}

# ----- Dashboard -----
resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = local.name
  dashboard_body = jsonencode({
    widgets = [
      {
        type       = "alarm", x = 0, y = 0, width = 24, height = 3
        properties = { title = "Alarms", alarms = [for a in aws_cloudwatch_metric_alarm.this : a.arn] }
      },
      {
        type = "metric", x = 0, y = 3, width = 12, height = 6
        properties = {
          title = "Requests and errors (API Gateway)", region = local.region, stat = "Sum", period = 300, view = "timeSeries"
          metrics = [
            ["AWS/ApiGateway", "Count", "ApiId", aws_apigatewayv2_api.app.id, "Stage", "$default"],
            [".", "4xx", ".", ".", ".", "."],
            [".", "5xx", ".", ".", ".", "."]
          ]
        }
      },
      {
        type = "metric", x = 12, y = 3, width = 12, height = 6
        properties = {
          title = "Latency (ms)", region = local.region, period = 300, view = "timeSeries"
          metrics = [
            ["AWS/ApiGateway", "Latency", "ApiId", aws_apigatewayv2_api.app.id, "Stage", "$default", { stat = "p50" }],
            ["...", { stat = "p95" }],
            ["AWS/Lambda", "Duration", "FunctionName", aws_lambda_function.app.function_name, { stat = "p95", label = "Lambda p95" }]
          ]
        }
      },
      {
        type = "metric", x = 0, y = 9, width = 12, height = 6
        properties = {
          title   = "Sign-ins and identity", region = local.region, stat = "Sum", period = 3600, view = "timeSeries"
          metrics = [for m in ["SignInCompleted", "IdentityProven", "IdentityNotProven", "HandoffRedeemed"] : ["GovukOneLoginRp", m, "Environment", var.env]]
        }
      },
      {
        type = "metric", x = 12, y = 9, width = 12, height = 6
        properties = {
          title = "Security signals and health", region = local.region, stat = "Sum", period = 300, view = "timeSeries"
          metrics = concat(
            [for m in ["CallbackRejected", "HandoffRejected", "OneLoginError"] : ["GovukOneLoginRp", m, "Environment", var.env]],
            [["GovukOneLoginRp", "HealthCheckSucceeded", "Environment", var.env, { stat = "Minimum" }]]
          )
        }
      },
      {
        type = "metric", x = 0, y = 15, width = 12, height = 6
        properties = {
          title = "Lambda", region = local.region, stat = "Sum", period = 300, view = "timeSeries"
          metrics = [
            ["AWS/Lambda", "Invocations", "FunctionName", aws_lambda_function.app.function_name],
            [".", "Errors", ".", "."],
            [".", "Throttles", ".", "."],
            [".", "ConcurrentExecutions", ".", ".", { stat = "Maximum" }]
          ]
        }
      },
      {
        type = "log", x = 12, y = 15, width = 12, height = 6
        properties = {
          title = "Latest errors", region = local.region, view = "table"
          query = "SOURCE '${aws_cloudwatch_log_group.app.name}' | fields @timestamp, requestId, path, error | filter level = \"error\" | sort @timestamp desc | limit 20"
        }
      }
    ]
  })
}
