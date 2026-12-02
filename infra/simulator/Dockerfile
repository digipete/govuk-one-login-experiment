# The official GOV.UK One Login simulator, made runnable on AWS Lambda by adding the
# Lambda Web Adapter (it turns Lambda invocations into HTTP requests on :3000).
# Pin SIMULATOR_IMAGE to a digest for repeatable builds; CI passes the one it pulled.
ARG SIMULATOR_IMAGE=ghcr.io/govuk-one-login/simulator:latest
FROM public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0 AS adapter
FROM ${SIMULATOR_IMAGE}
COPY --from=adapter /lambda-adapter /opt/extensions/lambda-adapter
# Lambda's filesystem is read-only apart from /tmp: start Node directly rather than via
# `npm start` (npm writes logs and cache under $HOME).
ENV HOME=/tmp
WORKDIR /app
ENTRYPOINT ["node", "dist/server.js"]
CMD []
