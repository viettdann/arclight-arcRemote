#!/usr/bin/env bash
# The script may run from stdin, so it must not rely on BASH_SOURCE and every prompt reads from /dev/tty.
set -euo pipefail

ROOT="$HOME/.arcremote"
BIN="$ROOT/arcremote"
ENV_FILE="$ROOT/.env"
# The server replaces the placeholder when it serves this script; the copy a binary prints keeps it and reads .env instead.
SERVER_URL="__ARCREMOTE_SERVER_URL__"
SERVICE=arcremote
LABEL=com.arclight.arcremote
UNIT_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$SERVICE.service"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_FILE="$HOME/Library/Logs/$SERVICE.log"
# Same names as arcremote/src/update.ts; rename both together.
ARCREMOTE_PREV="$BIN.prev"
ARCREMOTE_HEALTHY="$ROOT/arcremote.healthy"
ARCREMOTE_BAD="$ROOT/arcremote.bad"
START_ATTEMPTS="$ROOT/start-attempts"
ROLLBACK_AFTER=3
ROLLBACK_MIN_SECONDS=120

die() { echo "install.sh: $*" >&2; exit 1; }

OS=$(uname -s)
case "$OS" in
  Linux | Darwin) ;;
  *) die "unsupported OS $OS" ;;
esac

MANIFEST=""
MANIFEST_VERSION=""
DL_TMP=""
UPDATE_LOCK="$ROOT/update.lock"
LOCKED=0
DOWNLOADED=0
URL_RESOLVED=0

have_tty() {
  { true </dev/tty; } 2>/dev/null
}

# Shows enough of a key to spot a bad paste (extra text before or after) without printing the secret.
mask_key() {
  local k=$1 n=${#1}
  if [ "$n" -le 8 ]; then
    printf '%s characters' "$n"
  elif [[ "$k" == arc-rmt-* ]]; then
    printf 'arc-rmt-…%s (%s characters)' "${k: -4}" "$n"
  else
    printf '%s…%s (%s characters)' "${k:0:4}" "${k: -4}" "$n"
  fi
}

confirm() {
  local answer=""
  have_tty || return 1
  printf '%s ' "$1" >/dev/tty
  read -r answer </dev/tty || true
  [ "$answer" = y ]
}

end_download() {
  if [ -n "$DL_TMP" ]; then rm -rf "$DL_TMP"; fi
  DL_TMP=""
  if [ "$LOCKED" = 1 ]; then rm -f "$UPDATE_LOCK"; fi
  LOCKED=0
}

# Same file as installArcremoteRelease() in arcremote/src/update.ts; a lock whose pid no longer runs is taken over.
take_update_lock() {
  local pid attempt
  for attempt in 1 2; do
    if (set -C; printf '%s\n' "$$" >"$UPDATE_LOCK") 2>/dev/null; then
      LOCKED=1
      return 0
    fi
    [ -e "$UPDATE_LOCK" ] || continue
    pid=$(cat "$UPDATE_LOCK" 2>/dev/null || true)
    # An empty file is a holder that has created it but not written its pid yet.
    if [[ "$pid" =~ ^[0-9]+$ ]] && ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$UPDATE_LOCK"
      continue
    fi
    die "another update is running (pid ${pid:-unknown}); try again when it finishes, or delete $UPDATE_LOCK if nothing is updating"
  done
  die "cannot take $UPDATE_LOCK"
}

require_env_file() {
  [ -f "$ENV_FILE" ] || die "$ENV_FILE is missing (run install.sh setup)"
}

load_env() {
  require_env_file
  set +u
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
  set -u
}

# Prints the value .env itself gives a variable; one inherited from the caller's environment does not count.
env_value() {
  [ -f "$ENV_FILE" ] || return 0
  (unset "$1" && load_env && printf '%s' "${!1:-}") 2>/dev/null || true
}

# .env wins when it exists; otherwise the URL the server wrote into this script. Neither set is an error.
resolve_server_url() {
  local value=""
  [ "$URL_RESOLVED" = 0 ] || return 0
  value=$(env_value ARCREMOTE_SERVER_URL)
  [ -z "$value" ] || SERVER_URL="$value"
  while [ "${SERVER_URL%/}" != "$SERVER_URL" ]; do SERVER_URL=${SERVER_URL%/}; done
  case "$SERVER_URL" in
    http://?* | https://?*) ;;
    *) die "no server URL: set ARCREMOTE_SERVER_URL in $ENV_FILE, or download install.sh from your arcRemote server" ;;
  esac
  URL_RESOLVED=1
}

resolves() {
  if [ "$OS" = Linux ]; then
    getent hosts "$1" >/dev/null
  else
    dscacheutil -q host -a name "$1" | grep -q ip_address
  fi
}

has_default_route() {
  if [ "$OS" = Linux ]; then
    ip route show default | grep -q .
  else
    route -n get default >/dev/null 2>&1
  fi
}

# User units cannot order after the system network-online.target, so the service polls before it starts the binary.
wait_network() {
  local url host deadline
  load_env
  url="${ARCREMOTE_SERVER_URL:-}"
  deadline=$((SECONDS + 300))
  if [ -n "$url" ]; then
    host=${url#*://}
    host=${host%%[:/]*}
    until resolves "$host"; do
      [ "$SECONDS" -lt "$deadline" ] || die "cannot resolve $host after 300s"
      sleep 2
    done
  else
    until has_default_route; do
      [ "$SECONDS" -lt "$deadline" ] || die "no default route after 300s"
      sleep 2
    done
  fi
}

# A binary that never started keeps the older ARCREMOTE_PREV, so a rollback never restores a second broken build.
keep_previous_arcremote() {
  local v
  v=$("$BIN" --version 2>/dev/null || true)
  if [ -e "$BIN" ] && { [ ! -e "$ARCREMOTE_PREV" ] || { [ -n "$v" ] && [ "$v" = "$(cat "$ARCREMOTE_HEALTHY" 2>/dev/null || true)" ]; }; }; then
    rm -f "$ARCREMOTE_PREV"
    ln -f "$BIN" "$ARCREMOTE_PREV" 2>/dev/null || cp -p "$BIN" "$ARCREMOTE_PREV" || true
  fi
  rm -f "$START_ATTEMPTS"
}

# arcremote writes its version to ARCREMOTE_HEALTHY once started; a build that has not after ROLLBACK_AFTER starts spanning ROLLBACK_MIN_SECONDS is replaced by ARCREMOTE_PREV.
rollback_failing_arcremote() {
  local v n=0 first="" now
  v=$("$BIN" --version 2>/dev/null || true)
  if [ -n "$v" ] && [ "$v" = "$(cat "$ARCREMOTE_HEALTHY" 2>/dev/null || true)" ]; then
    rm -f "$START_ATTEMPTS"
    return 0
  fi
  if [ -f "$START_ATTEMPTS" ]; then read -r n first <"$START_ATTEMPTS" || true; fi
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  now=$(date +%s)
  [[ "$first" =~ ^[0-9]+$ ]] || first=$now
  n=$((n + 1))
  # Bookkeeping is best-effort: a failed write must never keep arcremote from starting.
  printf '%s %s\n' "$n" "$first" 2>/dev/null >"$START_ATTEMPTS" || return 0
  # The time window keeps a short network outage during start-up from rolling back a good build.
  [ "$n" -gt "$ROLLBACK_AFTER" ] && [ $((now - first)) -ge "$ROLLBACK_MIN_SECONDS" ] && [ -x "$ARCREMOTE_PREV" ] || return 0
  # Exit 2 is a binary older than `check-upgrade`, which can't tell, so it is restored as before.
  local rc=0
  "$ARCREMOTE_PREV" check-upgrade >/dev/null || rc=$?
  if [ "$rc" -ne 0 ] && [ "$rc" -ne 2 ]; then
    echo "arcremote-rollback: refused: ${v:-unknown} failed to start $((n - 1)) times, but the previous arcremote cannot open the database" >&2
    return 0
  fi
  mv -f "$ARCREMOTE_PREV" "$BIN"
  printf '%s\n' "${v:-unknown}" 2>/dev/null >"$ARCREMOTE_BAD" || true
  rm -f "$START_ATTEMPTS"
  echo "arcremote-rollback: ${v:-unknown} failed to start $((n - 1)) times; restored $("$BIN" --version 2>/dev/null || echo unknown)" >&2
}

run() {
  load_env
  cd "$ROOT"
  rollback_failing_arcremote
  export ARCREMOTE_SUPERVISED=1
  exec "$BIN"
}

check_env() {
  local name missing=""
  require_env_file
  for name in ARCREMOTE_SERVER_URL ARCREMOTE_SERVER_KEY; do
    if [ -z "$(env_value "$name")" ]; then
      missing="$missing${missing:+ }$name"
    fi
  done
  [ -z "$missing" ] || die ".env must set: $missing"
  (load_env && "$BIN" check-config) || die ".env has invalid arcremote settings (see the error above)"
}

ask() {
  local answer=""
  if have_tty; then
    printf '%s%s: ' "$1" "${2:+ [$2]}" >/dev/tty
    read -r answer </dev/tty || true
  fi
  printf '%s' "${answer:-$2}"
}

# Same shape as randomMachineId() in shared/src/tunnel.ts: arc- and 6 characters of ID_ALPHABET.
random_machine_id() {
  local alphabet=0123456789abcdefghjkmnpqrstvwxyz id=arc- b
  for b in $(od -An -tu1 -N6 /dev/urandom); do id="$id${alphabet:b%32:1}"; done
  printf '%s' "$id"
}

setup() {
  local key="${ARCREMOTE_SERVER_KEY:-}" name="${ARCREMOTE_NAME:-}" id="${ARCREMOTE_ID:-}" abs_home
  case "$HOME" in
    /*) abs_home="$HOME" ;;
    *) die "HOME must be an absolute path" ;;
  esac
  case "$abs_home" in
    *[[:space:]\$\"\'\\\`]*) die "HOME must not contain whitespace, \$, quotes, backslash or backtick" ;;
  esac
  resolve_server_url
  if [ -e "$ENV_FILE" ]; then
    if ! confirm "Overwrite $ENV_FILE? [y/N]"; then
      echo "setup: kept $ENV_FILE"
      return 0
    fi
    # The data dir is bound to its ARCREMOTE_ID, so an overwrite keeps it.
    [ -n "$id" ] || id=$(env_value ARCREMOTE_ID)
    [ -n "$name" ] || name=$(env_value ARCREMOTE_NAME)
  fi
  if [ -z "$key" ]; then
    have_tty || die "set ARCREMOTE_SERVER_KEY or run in a terminal"
    printf 'Server key (arc-rmt-...): ' >/dev/tty
    read -r -s key </dev/tty || true
    printf '\n' >/dev/tty
  fi
  # A pasted key often carries stray spaces or a newline; a key itself has none.
  key=$(printf '%s' "$key" | tr -d '[:space:]')
  local pattern='^arc-rmt-[0-9a-hjkmnp-tv-z]{24}$'
  (
    export LC_ALL=C
    [[ "$key" =~ $pattern ]]
  ) || die "ARCREMOTE_SERVER_KEY must look like arc-rmt- followed by 24 characters, got $(mask_key "$key")"
  echo "server key: $(mask_key "$key")"

  [ -n "${ARCREMOTE_NAME:-}" ] || name=$(ask "Machine name" "${name:-$(hostname -s 2>/dev/null || uname -n)}")
  [ -n "$name" ] || name=$(random_machine_id)
  [ "${#name}" -le 60 ] || die "ARCREMOTE_NAME must be at most 60 characters"
  case "$name" in *"'"*) die "ARCREMOTE_NAME must not contain a single quote" ;; esac
  [[ ! "$name" =~ [[:cntrl:]] ]] || die "ARCREMOTE_NAME must not contain control characters"

  [ -n "${ARCREMOTE_ID:-}" ] || id=$(ask "Machine ID" "${id:-$(random_machine_id)}")
  [ -z "$id" ] || [[ "$id" =~ ^[A-Za-z0-9._-]{6,64}$ ]] || die "ARCREMOTE_ID must be 6-64 characters of A-Z a-z 0-9 . _ -"

  mkdir -p "$ROOT"
  # Create the file private before any secret goes into it.
  (umask 077; : >"$ENV_FILE")
  chmod 600 "$ENV_FILE"
  {
    echo "ARCREMOTE_SERVER_URL=$SERVER_URL"
    echo "ARCREMOTE_SERVER_KEY=$key"
    echo "ARCREMOTE_DATA_DIR=$abs_home/.arcremote/data"
    echo "ARCREMOTE_NAME='$name'"
    echo "ARCREMOTE_ID=$id"
  } >"$ENV_FILE"
  echo "wrote $ENV_FILE"
}

installed_version() {
  "$BIN" --version 2>/dev/null || true
}

release_base() {
  printf '%s/arcremote' "$SERVER_URL"
}

manifest_field() {
  printf '%s\n' "$MANIFEST" | grep -F -m1 "\"$TARGET\":" | sed -n -E "$1" || true
}

fetch_manifest() {
  local os arch base pattern='^[0-9]+\.[0-9]+\.[0-9]+$'
  case "$(uname -s | tr '[:upper:]' '[:lower:]')" in
    linux) os=linux ;;
    darwin) os=darwin ;;
    *) die "unsupported OS $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) die "unsupported architecture $(uname -m)" ;;
  esac
  TARGET="$os-$arch"
  case "$TARGET" in
    linux-x64 | linux-arm64 | darwin-arm64) ;;
    *) die "unsupported platform $TARGET (supported: linux-x64, linux-arm64, darwin-arm64)" ;;
  esac
  command -v curl >/dev/null || die "curl not found on PATH"
  resolve_server_url
  base=$(release_base)
  MANIFEST=$(curl -fsSL --connect-timeout 30 --max-time 60 "$base/manifest.json") ||
    die "cannot fetch $base/manifest.json"
  MANIFEST_VERSION=$(printf '%s\n' "$MANIFEST" | sed -n -E '/^[[:space:]]*"version":/{s/.*"version":[[:space:]]*"([^"]*)".*/\1/p;q;}')
  [[ "$MANIFEST_VERSION" =~ $pattern ]] || die "manifest has no valid version"
}

check_file_name() {
  [[ "$1" =~ ^[A-Za-z0-9._-]+$ ]] || die "manifest file name '$1' is not allowed"
}

verify_tarball() {
  local path="$1" file="$2" size="$3" sha="$4" actual out
  actual=$(wc -c <"$path" | tr -d '[:space:]')
  [ "$actual" = "$size" ] || die "size mismatch for $file: expected $size bytes, got $actual"
  if command -v sha256sum >/dev/null; then
    out=$(sha256sum "$path")
  elif command -v shasum >/dev/null; then
    out=$(shasum -a 256 "$path")
  else
    die "sha256sum or shasum is required to verify $file"
  fi
  actual=${out%%[[:space:]]*}
  [ "$actual" = "$sha" ] || die "checksum mismatch for $file: expected $sha, got $actual"
}

download() {
  local file sha size attempt have rc base
  [ -n "$MANIFEST" ] || fetch_manifest
  base=$(release_base)
  file=$(manifest_field 's/.*"file":[[:space:]]*"([^"]*)".*/\1/p')
  sha=$(manifest_field 's/.*"sha256":[[:space:]]*"([^"]*)".*/\1/p')
  size=$(manifest_field 's/.*"size":[[:space:]]*([0-9]+).*/\1/p')
  [ -n "$file" ] && [ -n "$sha" ] && [ -n "$size" ] || die "manifest has no complete entry for $TARGET"
  check_file_name "$file"

  mkdir -p "$ROOT"
  trap end_download EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  take_update_lock
  DL_TMP=$(mktemp -d)
  echo "downloading $file ($MANIFEST_VERSION)"
  attempt=1
  while :; do
    if [ -f "$DL_TMP/$file" ]; then
      have=$(wc -c <"$DL_TMP/$file" | tr -d '[:space:]')
      [ "$have" = "$size" ] && break
      [ "$have" -gt "$size" ] && rm -f "$DL_TMP/$file"
    fi
    rc=0
    curl -fL -C - --connect-timeout 30 --max-time 900 -o "$DL_TMP/$file" "$base/download/$file" || rc=$?
    [ "$rc" -eq 0 ] && break
    # 33: the server ignored the range, so the next attempt starts over.
    if [ "$rc" -eq 33 ]; then rm -f "$DL_TMP/$file"; fi
    [ "$attempt" -lt 3 ] || die "cannot download $base/download/$file"
    sleep $((attempt * 5))
    attempt=$((attempt + 1))
  done
  verify_tarball "$DL_TMP/$file" "$file" "$size" "$sha"

  mkdir "$DL_TMP/x"
  tar -xzf "$DL_TMP/$file" -C "$DL_TMP/x" || die "cannot extract $file"
  [ -f "$DL_TMP/x/arcremote/arcremote" ] || die "$file does not contain arcremote/arcremote"
  mv "$DL_TMP/x/arcremote/arcremote" "$BIN.new"
  chmod 755 "$BIN.new"
  # Gatekeeper blocks running a quarantined binary.
  if [ "$OS" = Darwin ]; then xattr -d com.apple.quarantine "$BIN.new" 2>/dev/null || true; fi
  # Runs from $ROOT, not $DL_TMP: a noexec /tmp cannot run it.
  if [ -f "$ENV_FILE" ] && ! (load_env && cd "$ROOT" && "$BIN.new" check-upgrade >/dev/null); then
    rm -f "$BIN.new"
    die "update refused by the new arcremote; kept the installed arcremote (see above)"
  fi
  keep_previous_arcremote
  mv -f "$BIN.new" "$BIN"
  "$BIN" install-script >"$ROOT/install.sh.new" || die "arcremote could not print install.sh"
  chmod 755 "$ROOT/install.sh.new"
  # Replace by rename: a running install.sh keeps reading its old file.
  mv -f "$ROOT/install.sh.new" "$ROOT/install.sh"
  end_download
  echo "installed arcremote $MANIFEST_VERSION in $ROOT"
}

# systemd expands % and $, quoted unit values cannot hold a quote or backslash, and the plist is written unescaped.
check_paths() {
  case "$ROOT$PATH" in
    *[%\$\"\\\&\<\>]*) die "the install path and PATH must not contain % \$ \" \\ & < or >" ;;
  esac
}

unit_text() {
  cat <<UNIT
[Unit]
Description=arcRemote
StartLimitIntervalSec=0

[Service]
Type=simple
WorkingDirectory=$ROOT
Environment="PATH=$PATH"
ExecStartPre="$ROOT/install.sh" wait-network
ExecStart="$ROOT/install.sh" run
Restart=always
RestartSec=5
TimeoutStartSec=330
TimeoutStopSec=30

[Install]
WantedBy=default.target
UNIT
}

# launchd has no pre-start step, so one shell command waits for the network and then becomes install.sh run.
plist_text() {
  cat <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>"$ROOT/install.sh" wait-network &amp;&amp; exec "$ROOT/install.sh" run</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$PATH</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_FILE</string>
  <key>StandardErrorPath</key>
  <string>$LOG_FILE</string>
</dict>
</plist>
PLIST_EOF
}

# Returns 1 when the unit/plist on disk already matches.
write_service() {
  local file text
  if [ "$OS" = Linux ]; then
    file="$UNIT_FILE"
    text=$(unit_text)
  else
    file="$PLIST"
    text=$(plist_text)
    mkdir -p "$HOME/Library/Logs"
  fi
  if [ -f "$file" ] && [ "$(cat "$file")" = "$text" ]; then return 1; fi
  mkdir -p "$(dirname "$file")"
  printf '%s\n' "$text" >"$file"
}

# $1 = 1 restarts arcremote; otherwise it is only started when not running.
start_service() {
  if [ "$OS" = Linux ]; then
    systemctl --user daemon-reload
    if [ "$1" = 1 ]; then
      systemctl --user enable "$SERVICE.service"
      systemctl --user restart "$SERVICE.service"
    else
      systemctl --user enable --now "$SERVICE.service"
    fi
    return 0
  fi
  local domain
  domain="gui/$(id -u)"
  if [ "$1" != 1 ] && launchctl print "$domain/$LABEL" >/dev/null 2>&1; then return 0; fi
  launchctl bootout "$domain/$LABEL" 2>/dev/null || true
  # bootout returns before launchd drops the service; bootstrapping too early fails with "5: Input/output error".
  local deadline=$((SECONDS + 10))
  while launchctl print "$domain/$LABEL" >/dev/null 2>&1 && [ "$SECONDS" -lt "$deadline" ]; do
    sleep 1
  done
  launchctl bootstrap "$domain" "$PLIST"
}

ensure_latest() {
  fetch_manifest
  if [ ! -e "$BIN" ] || [ "$("$BIN" --version 2>/dev/null || true)" != "$MANIFEST_VERSION" ]; then
    download
    DOWNLOADED=1
  fi
}

install() {
  local changed=0
  check_paths
  mkdir -p "$ROOT"
  ensure_latest
  changed=$DOWNLOADED
  if [ ! -e "$ENV_FILE" ]; then
    setup
    changed=1
  fi
  check_env
  if write_service; then changed=1; fi
  start_service "$changed"
  if [ "$OS" = Linux ]; then
    local user="${USER:-$(id -un)}"
    # Enabling linger as a normal user needs polkit; skip it when it is already on.
    if [ "$(loginctl show-user "$user" -p Linger --value 2>/dev/null)" != yes ]; then
      loginctl enable-linger "$user" || die "enable-linger failed; run: sudo loginctl enable-linger $user"
    fi
    systemctl --user --no-pager status "$SERVICE.service" || true
  fi
  if [ "$changed" = 0 ]; then echo "already installed at $MANIFEST_VERSION"; fi
}

update() {
  local changed
  if [ ! -e "$BIN" ] || [ ! -e "$ENV_FILE" ]; then
    die "not installed; run install.sh install"
  fi
  check_paths
  ensure_latest
  changed=$DOWNLOADED
  if write_service; then changed=1; fi
  if [ "$changed" = 0 ]; then
    echo "already at $MANIFEST_VERSION"
    return 0
  fi
  start_service 1
  if [ "$OS" = Linux ]; then systemctl --user --no-pager status "$SERVICE.service" || true; fi
}

uninstall() {
  if [ "$OS" = Linux ]; then
    systemctl --user disable --now "$SERVICE.service" 2>/dev/null || true
    rm -f "$UNIT_FILE"
    systemctl --user daemon-reload
  else
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
  fi
}

# Succeeds when $1 is a newer X.Y.Z than $2; fails when either is not X.Y.Z.
version_newer() {
  local a b i
  [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$2" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  IFS=. read -r -a a <<<"$1"
  IFS=. read -r -a b <<<"$2"
  for i in 0 1 2; do
    if [ "$((10#${a[i]}))" -gt "$((10#${b[i]}))" ]; then return 0; fi
    if [ "$((10#${a[i]}))" -lt "$((10#${b[i]}))" ]; then return 1; fi
  done
  return 1
}

menu() {
  local name installed state latest choice default i items=()
  name=$(env_value ARCREMOTE_NAME)
  installed=$(installed_version)
  if [ "$OS" = Linux ]; then
    # is-active exits non-zero when the service is stopped.
    state=$(systemctl --user is-active "$SERVICE.service" 2>/dev/null || true)
  elif launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
    state=running
  else
    state=stopped
  fi
  latest=$( (fetch_manifest && printf '%s' "$MANIFEST_VERSION") 2>/dev/null || true)
  {
    echo "Machine: ${name:-unknown}"
    echo "Installed: ${installed:-unknown}"
    echo "Service: ${state:-unknown}"
    echo "Latest: ${latest:-unknown}"
    echo
  } >/dev/tty
  if version_newer "$latest" "$installed"; then items+=(update); fi
  items+=(restart quit)
  default=${#items[@]}
  if [ "${items[0]}" = update ]; then default=1; fi
  for i in "${!items[@]}"; do
    case "${items[i]}" in
      update) echo "$((i + 1))) Update to $latest" ;;
      restart) echo "$((i + 1))) Restart" ;;
      quit) echo "$((i + 1))) Quit" ;;
    esac
  done >/dev/tty
  while :; do
    printf 'Choose [%s]: ' "$default" >/dev/tty
    choice=""
    # End of input quits rather than taking the default.
    read -r choice </dev/tty || { echo >/dev/tty; return 0; }
    choice=${choice:-$default}
    if [[ "$choice" =~ ^[0-9]+$ ]] && [ "$choice" -ge 1 ] && [ "$choice" -le "${#items[@]}" ]; then break; fi
  done
  case "${items[choice - 1]}" in
    update) update ;;
    restart) restart ;;
    quit) return 0 ;;
  esac
}

status() {
  if [ "$OS" = Linux ]; then
    systemctl --user --no-pager status "$SERVICE.service"
  else
    launchctl print "gui/$(id -u)/$LABEL"
  fi
}

logs() {
  if [ "$OS" = Linux ]; then
    journalctl --user -u "$SERVICE.service" -f
  else
    touch "$LOG_FILE"
    tail -f "$LOG_FILE"
  fi
}

restart() {
  local service="$UNIT_FILE"
  if [ "$OS" = Darwin ]; then service="$PLIST"; fi
  if [ ! -e "$BIN" ] || [ ! -e "$ENV_FILE" ] || [ ! -e "$service" ]; then die "not installed; run install.sh install"; fi
  start_service 1
}

# Keep this dispatcher last: when piped into bash, nothing may follow it on stdin.
case "${1:-}" in
  "")
    if have_tty && [ -e "$BIN" ] && [ -e "$ENV_FILE" ]; then menu; else install; fi
    ;;
  install) install ;;
  setup) setup ;;
  update) update ;;
  restart) restart ;;
  uninstall) uninstall ;;
  status) status ;;
  logs) logs ;;
  run) run ;;
  wait-network) wait_network ;;
  *) die "usage: install.sh install | setup | update | restart | uninstall | status | logs" ;;
esac
