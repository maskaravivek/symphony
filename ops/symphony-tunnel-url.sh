#!/bin/sh
# Prints the dashboard's current try.cloudflare.com URL (quick tunnels get a new one on every restart).
LOG="${1:-$HOME/Library/Logs/Symphony/tunnel.err.log}"
URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG" 2>/dev/null | tail -1)
if [ -z "$URL" ]; then
  echo "No tunnel URL found in $LOG (is com.mangoappstudio.symphony-tunnel running?)" >&2
  exit 1
fi
echo "$URL"
