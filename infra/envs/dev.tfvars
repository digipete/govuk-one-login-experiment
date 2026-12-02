# dev: app + hosted One Login simulator. Deployed automatically on every merge to main.
env           = "dev"
use_simulator = true
# simulator_image_uri is passed by scripts/aws/deploy.sh (the image it just pushed)
# localhost:9090 lets test/handoff.mjs act as the front end against the deployed service.
frontend_return_urls = [
  "http://localhost:9090/auth/callback",
  "http://localhost:9090/signed-out",
]
# alert_emails is passed by deploy.sh from the ALERT_EMAILS variable, so addresses stay out of git.
