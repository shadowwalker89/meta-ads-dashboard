#!/usr/bin/env bash
set -euo pipefail

# USER-SCOPE installer for the Collector.
#
# WHY A SEPARATE SCRIPT, INSTEAD OF FIXING setup-collector.sh
#
# `setup-collector.sh` installs into /etc/systemd/system as root. That is a
# DIFFERENT management plane, and on this host it is the wrong one: every other
# meta-* unit (meta-browser-control, meta-dashboard, meta-agent-controller,
# meta-gui-recovery) is a user unit in /home/collector/.config/systemd/user with
# `WantedBy=default.target`. A system-scope Collector would be the only one, and
# would be invisible to `systemctl --user status` / `journalctl --user`, which is
# where an operator looks for everything else.
#
# So the system-scope script is left exactly as it is. Its semantics are not
# silently repurposed, because a script named `setup-collector.sh` that quietly
# installs user units is a trap for the next reader. Two scripts, two scopes,
# each obvious from its own name.
#
# WHAT THIS SCRIPT WILL NOT DO
#
# It does not restart, stop, or reconcile Browser Control. Browser Control is a
# separate unit with its own supervision problem, and this script has no business
# touching a live, human-signed-in Meta session.
#
# IT DOES NOT RUN A COLLECTION. It enables and starts the TIMER, which schedules
# the first run per the unit's own OnBootSec/OnUnitActiveSec. To collect right
# now, an operator starts the service deliberately, by hand.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SERVICE_FILE="$SCRIPT_DIR/meta-collector.service"
TIMER_FILE="$SCRIPT_DIR/meta-collector.timer"

# Derived from $HOME rather than hardcoded, so the script follows the invoking
# user. The guard below asserts that user is actually `collector`.
USER_UNIT_DIR="$HOME/.config/systemd/user"

ENV_FILE="/etc/meta-collector.env"
SOURCE_ENV="/home/collector/meta-ads-dashboard/.env.production"

EXPECTED_USER="collector"

log() { printf '==> %s\n' "$1"; }
die() { printf 'Error: %s\n' "$1" >&2; exit 1; }

# ---------------------------------------------------------------- preflight ---

[ "$(id -un)" = "$EXPECTED_USER" ] ||
  die "must run as '$EXPECTED_USER' (a user-scope unit needs that user's own manager); current user is '$(id -un)'"

[ -f "$SERVICE_FILE" ] || die "missing $SERVICE_FILE"
[ -f "$TIMER_FILE" ]   || die "missing $TIMER_FILE"

[ -f "$SOURCE_ENV" ] ||
  die "missing $SOURCE_ENV, which is where the signing secret is copied from"

# Linger is what lets the user manager run with no interactive session, so the
# timer fires on a reboot without anyone logging in. Without it this deployment
# silently stops working the moment the SSH session ends.
loginctl show-user "$EXPECTED_USER" --property=Linger --value 2>/dev/null | grep -qx yes ||
  die "linger is not enabled for '$EXPECTED_USER'; run: sudo loginctl enable-linger $EXPECTED_USER"

loginctl show-user "$EXPECTED_USER" --property=Linger --value | sed 's/^/    Linger=/'

# ------------------------------------------------------------- environment ---

# The Collector gets ONLY the four variables it reads. `.env.production` is not
# used wholesale on purpose: it also carries SUPABASE_URL, SUPABASE_ANON_KEY and
# AUTH_PROVIDER, which belong to the Dashboard and which the Collector never
# reads. Handing them to the Collector would widen the secret's blast radius for
# no benefit.
#
# SECRET HANDLING
#
# The secret is moved from file to file by REDIRECTION. It is never an argument
# to any command (argv is world-readable via /proc and is kept in shell history),
# never echoed (so it cannot land in a terminal log or a `set -x` trace), and
# never written into this repository. `install` sets owner and mode in one step,
# so the file is never briefly world- or group-readable.
if [ -f "$ENV_FILE" ]; then
  log "Validating existing $ENV_FILE"
else
  log "Creating $ENV_FILE from $SOURCE_ENV"

  umask 077
  tmp="$(mktemp "${TMPDIR:-/tmp}/meta-collector.env.XXXXXX")"
  # shellcheck disable=SC2064  # expand tmp NOW so the trap can still see it
  trap "rm -f '$tmp'" EXIT

  grep -m1 '^BROWSER_CONTROL_SECRET=' "$SOURCE_ENV" > "$tmp" ||
    die "BROWSER_CONTROL_SECRET not found in $SOURCE_ENV"

  {
    printf 'BROWSER_CONTROL_HOST=127.0.0.1\n'
    printf 'BROWSER_CONTROL_PORT=7443\n'
    printf 'DATABASE_PROVIDER=sqlite\n'
  } >> "$tmp"

  # /etc needs root. -n so this never blocks on a password prompt unattended.
  sudo -n install -m 600 -o "$EXPECTED_USER" -g "$EXPECTED_USER" "$tmp" "$ENV_FILE"
  rm -f "$tmp"
  trap - EXIT
fi

# Re-assert ownership and mode on every run, so an environment file that was
# hand-edited or restored from a backup cannot silently drift to something
# group- or world-readable.
sudo -n chown "$EXPECTED_USER:$EXPECTED_USER" "$ENV_FILE"
sudo -n chmod 600 "$ENV_FILE"

# Verify WITHOUT printing the secret: names, presence and length only.
for key in BROWSER_CONTROL_SECRET BROWSER_CONTROL_HOST BROWSER_CONTROL_PORT DATABASE_PROVIDER; do
  grep -q "^${key}=" "$ENV_FILE" || die "$ENV_FILE is missing $key"
done

secret_len="$(grep -m1 '^BROWSER_CONTROL_SECRET=' "$ENV_FILE" | cut -d= -f2- | tr -d '\n' | wc -c)"
[ "$secret_len" -ge 33 ] ||
  die "BROWSER_CONTROL_SECRET is shorter than the 32 characters Browser Control requires (got $((secret_len - 1)))"

log "$ENV_FILE validated (secret present, length $((secret_len - 1)), value not printed)"
stat -c '    %n  %U:%G  mode=%a' "$ENV_FILE"

# ----------------------------------------------------------------- install ---

log "Installing units into $USER_UNIT_DIR"
mkdir -p "$USER_UNIT_DIR"
cp "$SERVICE_FILE" "$USER_UNIT_DIR/meta-collector.service"
cp "$TIMER_FILE"   "$USER_UNIT_DIR/meta-collector.timer"

# -------------------------------------------------------------- preflight 2 ---

# Validate the units AS THE USER MANAGER WILL SEE THEM, before anything is
# enabled. `systemd-analyze verify` needs no root for user units.
log "Verifying units"
systemd-analyze --user verify \
  "$USER_UNIT_DIR/meta-collector.service" \
  "$USER_UNIT_DIR/meta-collector.timer"

systemctl --user daemon-reload

# Only now is the timer safe to arm: the env file exists and is 0600, the units
# parse, and the manager has reloaded.
log "Enabling and starting meta-collector.timer"
systemctl --user enable meta-collector.timer
systemctl --user start   meta-collector.timer

# --------------------------------------------------------------- postflight ---

log "Timer state"
systemctl --user is-enabled meta-collector.timer
systemctl --user is-active  meta-collector.timer
systemctl --user list-timers meta-collector.timer --no-pager

cat <<'EOF'

==> Done. The Collector is now scheduled.

The timer is the ONLY trigger: meta-collector.service is deliberately not
enabled, because enabling a oneshot service directly would collect on boot
instead of on the package cadence.

  Next scheduled run:  systemctl --user list-timers meta-collector.timer
  Logs:               journalctl --user -u meta-collector.service -f
  Run once by hand:   systemctl --user start meta-collector.service
  Stop scheduling:    systemctl --user stop meta-collector.timer
  Disable permanently:systemctl --user disable meta-collector.timer

NOTE: the timer polls every 30 minutes. It does NOT collect every 30 minutes.
Every tick evaluates all accounts and each Package decides whether it is due.
EOF