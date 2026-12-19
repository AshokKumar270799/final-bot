"""Load Kite configuration into the observer process without writing secrets to disk."""
import base64
import json
import os
from urllib.request import Request, urlopen

metadata = "http://metadata.google.internal/computeMetadata/v1/"
project = "fabled-rookery-480215-d1"
request = Request(metadata + "instance/service-accounts/default/token",
                  headers={"Metadata-Flavor": "Google"})
with urlopen(request, timeout=10) as response:
    token = json.load(response)["access_token"]

for name in ("ZERODHA_API_KEY", "ZERODHA_API_SECRET", "ZERODHA_REDIRECT_URL"):
    url = f"https://secretmanager.googleapis.com/v1/projects/{project}/secrets/{name}/versions/latest:access"
    request = Request(url, headers={"Authorization": f"Bearer {token}"})
    with urlopen(request, timeout=10) as response:
        value = base64.b64decode(json.load(response)["payload"]["data"], validate=True).decode()
    if not value.strip():
        raise RuntimeError(f"Empty configuration for {name}")
    os.environ[name] = value

os.environ.update(KITE_OBSERVE_ONLY="0" if os.getenv("KITE_TRADING_MODE") == "options" else "1", NODE_ENV="production", NEXT_TELEMETRY_DISABLED="1",
                  HOSTNAME="127.0.0.1", PORT="3000")
os.execv("/usr/local/bin/node", ["node", "--max-old-space-size=384", "server.js"])
