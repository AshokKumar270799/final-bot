#!/bin/bash
# Double-click in Finder. Keep this window open until the callback completes.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
base=http://localhost:3000
listener() { lsof -nP -t -iTCP:3000 -sTCP:LISTEN 2>/dev/null || true; }
if [[ -z "$(listener)" ]]; then
  if [[ -z "${CLOUDSDK_CORE_ACCOUNT:-}" ]]; then
    if [[ -s .env.kite-account ]]; then
      CLOUDSDK_CORE_ACCOUNT=$(cat .env.kite-account)
    else
      CLOUDSDK_CORE_ACCOUNT=$(gcloud auth list --filter='status:ACTIVE' --format='value(account)')
    fi
    export CLOUDSDK_CORE_ACCOUNT
  fi
  echo "Connecting to the private GCP dashboard..."
  bash connect.sh &
  tunnel=$!
  for ((i=0; i<90; i++)); do
    [[ -n "$(listener)" ]] && break
    kill -0 "$tunnel" 2>/dev/null || { echo "GCP tunnel failed. Check your gcloud sign-in."; exit 1; }
    sleep 1
  done
fi
pid=$(listener)
[[ "$pid" =~ ^[0-9]+$ ]] || { echo "Cannot identify the GCP tunnel on port 3000."; exit 1; }
cmd=$(ps -p "$pid" -o command=)
if [[ "$cmd" != *kite-observer* || "$cmd" != *fabled-rookery-480215-d1* || "$cmd" != *127.0.0.1:3000:127.0.0.1:3000* ]]; then
  echo "Port 3000 belongs to a different app. Login stopped."
  exit 1
fi
status() {
  curl --noproxy '*' --max-time 25 -sS -4 "$base/api/zerodha/status" |
    node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8")); if(typeof s.connected!=="boolean")process.exit(1); console.log(s.connected)'
}
connected=$(status)
if [[ "$connected" == false ]]; then
  echo "Complete the official Kite sign-in in Chrome. Live options automation can resume after login."
  open -a "Google Chrome" "$base/api/zerodha/login"
  for ((i=0; i<55; i++)); do
    sleep 5
    connected=$(status)
    [[ "$connected" == true ]] && break
  done
fi
[[ "$connected" == true ]] || { echo "Login not confirmed. Run again to retry."; exit 1; }
echo "Kite session verified on GCP. The server can reuse it until expiry."
if [[ -n "${tunnel:-}" ]]; then
  echo "Keep this window open for dashboard access. Closing it does not stop the GCP scheduler."
  wait "$tunnel"
fi
