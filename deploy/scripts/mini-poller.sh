#!/usr/bin/env bash
# mini-poller.sh — the 1-minute cron on the mini (PLAN-v7 D6). crontab of user cao-relay-muse:
#   * * * * * /opt/cao-relay/deploy/scripts/mini-poller.sh >> /var/log/cao-relay-poller.log 2>&1
# No database key: the poller reads the `muse` identity token itself (keychain item nvg-doorman-identity, account muse) and calls
# the aos_relay_* wrappers with it and the publishable key. The fallback sweep's Slack read token also comes from the doorman
# with that identity. CAO_RELAY_DOORMAN_URL and SUPABASE_PUBLISHABLE_KEY come from relay.env. Nothing is read or passed on stdin.
set -euo pipefail
# shellcheck source=/dev/null
[ -f /etc/cao-relay/relay.env ] && set -a && . /etc/cao-relay/relay.env && set +a
export CAO_RELAY_VM_LAN="${CAO_RELAY_VM_LAN:-198.19.0.2}"
node /opt/cao-relay/dist/index.js poller
