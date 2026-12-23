// Structured JSON logs (one line per event) and CloudWatch custom metrics.
// Metrics use the Embedded Metric Format: a log line with an "_aws" block becomes a
// metric in CloudWatch with no SDK calls. Locally they are just log lines.
import { randomUUID } from "node:crypto";
import { config } from "./config.js";

export const METRIC_NAMESPACE = "GovukOneLoginRp";

export function log(level, msg, fields = {}) {
  const line = { level, msg, time: new Date().toISOString(), env: config.envName, ...fields };
  (level === "error" ? console.error : console.log)(JSON.stringify(line));
}

export function metric(name, value = 1, fields = {}) {
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          { Namespace: METRIC_NAMESPACE, Dimensions: [["Environment"]], Metrics: [{ Name: name, Unit: "Count" }] },
        ],
      },
      Environment: config.envName,
      [name]: value,
      msg: `metric ${name}`,
      ...fields,
    })
  );
}

// API Gateway request context, passed through by the Lambda Web Adapter as a header.
export function requestContext(req) {
  const raw = req.get("x-amzn-request-context");
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

// Personal invitation links work for whoever holds them, so the link is never written to a log.
// Anything after /invite/ that isn't one of our own pages is hidden (routes ignore case, so does this).
const INVITE_PAGES = new Set([
  "continue", "check-account", "switch-account", "sign-in", "not-for-me", "not-for-you", "used", "already-confirmed", "use-identity",
]);
export const safePath = (path) =>
  path.replace(/^(\/invite\/)([^/]+)/i, (all, prefix, part) => (INVITE_PAGES.has(part.toLowerCase()) ? all : `${prefix}[link hidden]`));

// Access log per request. Logs the path only: query strings carry codes and state.
export function requestLogger(req, res, next) {
  const started = process.hrtime.bigint();
  req.requestId = requestContext(req)?.requestId ?? randomUUID();
  res.set("x-request-id", req.requestId);
  res.on("finish", () => {
    log("info", "request", {
      requestId: req.requestId,
      method: req.method,
      path: safePath(req.path),
      status: res.statusCode,
      ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
    });
  });
  next();
}
