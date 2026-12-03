#!/bin/bash
set -euo pipefail

export PATH="/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"
GOG_PW_FILE="$HOME/.openclaw/secrets/gog_keyring_password"
if [ -r "$GOG_PW_FILE" ]; then
  export GOG_KEYRING_PASSWORD="$(cat "$GOG_PW_FILE")"
fi

cd "$HOME/kitchen-plugin-yot"
exec /opt/homebrew/opt/node@22/bin/npx tsx scripts/payout-reconciler.ts "$@"
