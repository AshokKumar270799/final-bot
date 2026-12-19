#!/bin/bash
set -eu
exec gcloud compute ssh kite-observer --project=fabled-rookery-480215-d1 --account="${CLOUDSDK_CORE_ACCOUNT:?Set CLOUDSDK_CORE_ACCOUNT to the project account}" --zone=us-central1-a --tunnel-through-iap --ssh-key-file="$HOME/.ssh/kite_observer" -- -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:3000:127.0.0.1:3000 -L 127.0.0.1:3100:127.0.0.1:3000
