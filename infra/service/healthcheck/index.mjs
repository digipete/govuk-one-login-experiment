// Scheduled health check (every 5 minutes). Probes the service like a user would and
// publishes HealthCheckSucceeded (1/0) as a CloudWatch metric via an EMF log line.
//   healthz          the app process is up
//   sign-in          discovery, secrets and DynamoDB all work (302 to One Login /authorize)
//   issuer-discovery One Login (or the simulator) is reachable
const { APP_URL, OIDC_ISSUER, ENV_NAME } = process.env;
const timeout = () => AbortSignal.timeout(8000);

async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    return { name, ok: true, ms: Date.now() - started };
  } catch (err) {
    return { name, ok: false, ms: Date.now() - started, error: err.message };
  }
}

export const handler = async () => {
  const results = await Promise.all([
    check("healthz", async () => {
      const r = await fetch(`${APP_URL}/healthz`, { signal: timeout() });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    }),
    check("sign-in", async () => {
      const r = await fetch(`${APP_URL}/sign-in`, { redirect: "manual", signal: timeout() });
      const location = r.headers.get("location") ?? "";
      if (r.status !== 302 || !location.includes("/authorize")) {
        throw new Error(`HTTP ${r.status}, location ${location.slice(0, 80) || "(none)"}`);
      }
    }),
    check("issuer-discovery", async () => {
      const r = await fetch(new URL(".well-known/openid-configuration", OIDC_ISSUER), { signal: timeout() });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    }),
  ]);
  const ok = results.every((r) => r.ok);
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: "GovukOneLoginRp",
            Dimensions: [["Environment"]],
            Metrics: [{ Name: "HealthCheckSucceeded", Unit: "Count" }],
          },
        ],
      },
      Environment: ENV_NAME,
      HealthCheckSucceeded: ok ? 1 : 0,
      level: ok ? "info" : "error",
      msg: ok ? "health check passed" : "health check FAILED",
      results,
    })
  );
  return { ok, results };
};
