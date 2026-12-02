#!/bin/sh
# Lambda entry point. The AWS Lambda Web Adapter (a Lambda layer) starts this script,
# waits for GET /healthz on :8080 to answer, then forwards API Gateway requests to it.
exec node src/server.js
