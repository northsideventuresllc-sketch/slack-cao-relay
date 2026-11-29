#!/usr/bin/env bash
# mini-checkin.sh — Claude CAO's 9am check-in report (R7-NEW-5 dead-alerter fallback).
# Run on the mini as cao-relay-muse (directly, or over SSH: ssh <MINI_SSH_DEST> /opt/cao-relay/deploy/scripts/mini-checkin.sh).
# Shows Muse CAO's and the poller's heartbeat ages and every unread alert in
# /var/lib/cao-relay/mini/alerts.jsonl. No database key: node reads the muse identity token from the keychain itself.
set -euo pipefail
# shellcheck source=/dev/null
[ -f /etc/cao-relay/relay.env ] && set -a && . /etc/cao-relay/relay.env && set +a
node /opt/cao-relay/dist/index.js checkin-report
