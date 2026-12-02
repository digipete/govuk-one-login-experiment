# ---------- Who may call the service-to-service API ----------
# The front-end server assumes this role (from any account listed in
# frontend_trusted_principals) and signs requests to /internal/* with it (SigV4).
resource "aws_iam_role" "frontend_caller" {
  name        = "${local.name}-frontend-caller"
  description = "Assumed by the front-end server to call ${local.app_url}/internal/*"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = length(var.frontend_trusted_principals) > 0 ? var.frontend_trusted_principals : ["arn:aws:iam::${local.account_id}:root"] }
      Action    = "sts:AssumeRole"
    }]
  })
  max_session_duration = 3600
}
resource "aws_iam_role_policy" "frontend_caller" {
  role = aws_iam_role.frontend_caller.id
  name = "invoke-internal-api"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "execute-api:Invoke"
      Resource = "${aws_apigatewayv2_api.app.execution_arn}/*/*/internal/*"
    }]
  })
}
