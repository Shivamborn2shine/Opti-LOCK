#!/usr/bin/env bash
# Uploads the Firebase settings + server key to the linked Vercel project (Production).
# Run it yourself — it handles secrets. Usage:
#   bash scripts/setup-vercel-env.sh ~/Downloads/opti-lock-5ac1b-firebase-adminsdk-xxxx.json
set -euo pipefail
cd "$(dirname "$0")/.."
KEY="${1:-}"
[ -f .env.local ] || { echo "✗ .env.local not found in $(pwd)"; exit 1; }
[ -n "$KEY" ] && [ -f "$KEY" ] || { echo "✗ Pass the downloaded service-account .json file as the first argument."; exit 1; }
grep -q '"private_key"' "$KEY" || { echo "✗ $KEY doesn't look like a Firebase service-account key."; exit 1; }

VC="npx --yes vercel@latest"
[ -d .vercel ] || { echo "→ Linking this folder to your Vercel project (choose opti-lock)…"; $VC link; }

set_var() {  # name, value-from-stdin
  $VC env rm "$1" production --yes >/dev/null 2>&1 || true
  $VC env add "$1" production >/dev/null && echo "✓ $1"
}

while IFS='=' read -r name value; do
  [[ "$name" =~ ^VITE_FIREBASE_[A-Z_]+$ ]] || continue
  value="${value%\"}"; value="${value#\"}"; value="${value%$'\r'}"
  printf '%s' "$value" | set_var "$name"
done < .env.local

tr -d '\n' < "$KEY" | set_var FIREBASE_SERVICE_ACCOUNT
echo "Done. Now redeploy (or tell Claude to trigger the redeploy)."
