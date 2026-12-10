#!/bin/bash
# Runs Friday in the background on a Linux server (systemd) without getting in the way of the server's
# other apps: its own user and folder (/opt/friday), its own copy of Node, a memory cap, the lowest CPU
# priority, first in line to be stopped if the server runs out of memory, and a sandbox that hides /var/www, /home,
# the kernel's settings and logs, devices and other users' processes.
#
#   sudo scripts/linux-service.sh install    # set up; then put .env (and data/ if moving) in /opt/friday/app
#   sudo scripts/linux-service.sh update     # pull the latest code from GitHub and restart (goes back if it fails)
#   sudo scripts/linux-service.sh restart    # after changing /opt/friday/app/.env
#   sudo scripts/linux-service.sh logs       # follow the log (Ctrl+C to stop following)
#   sudo scripts/linux-service.sh backup     # back up data now (also runs daily at 03:30 into /opt/friday/backups)
#   sudo scripts/linux-service.sh restore <backup> [age key file]  # put a backup back (scripts/backup.sh)
#   sudo scripts/linux-service.sh admin      # the dashboard's sign-in (PUBLIC_URL/admin): username and password
#   sudo scripts/linux-service.sh uninstall  # stop and remove the service (keeps /opt/friday)
set -euo pipefail
# .env and its temporary copy hold every key, so nothing this script writes is readable by others unless it says so:
# Node, the website folder and the systemd units get their modes set where they're written.
umask 077

NAME="friday"
HOME_DIR="/opt/friday"
APP="$HOME_DIR/app"
REPO="${FRIDAY_REPO:-https://github.com/albird97/friday.git}"
NODE_VERSION="22.23.4"
NODE_DIR="$HOME_DIR/node"
UNIT="/etc/systemd/system/$NAME.service"
ENV="$APP/.env"
NGINX="/etc/nginx"
WEB_ROOT="/var/www/$NAME"
LETSENCRYPT="/etc/letsencrypt"
# How long Friday must stay up after a restart before `update` and `restore` call it a success.
SETTLE_SECONDS="${SETTLE_SECONDS:-20}"

as_friday() { sudo -u "$NAME" env HOME="$HOME_DIR" PATH="$NODE_DIR/bin:/usr/bin:/bin" "$@"; }

# .env holds every key: only Friday's user may read it, however it was copied or edited.
protect_env() {
  [ -f "$ENV" ] || return 0
  chown "$NAME:$NAME" "$ENV"
  chmod 600 "$ENV"
}

# Sets one variable in .env and keeps the rest.
set_env() {
  grep -v "^$1=" "$ENV" > "$ENV.new" || true
  printf '%s=%s\n' "$1" "$2" >> "$ENV.new"
  cat "$ENV.new" > "$ENV"
  rm -f "$ENV.new"
  protect_env
}

# Runs the given functions in order and sets STEPS_STATUS to 0 when all of them succeeded. Not `if step`: bash ignores
# set -e inside a function whose result is tested, so a step failing halfway would go unnoticed.
try_steps() {
  set +e
  (
    set -e
    for step in "$@"; do "$step"; done
  )
  STEPS_STATUS=$?
  set -e
}

# True when Friday is still running SETTLE_SECONDS after a (re)start, without systemd having had to restart it.
settled() {
  local restarts i
  restarts="$(systemctl show -p NRestarts --value "$NAME")"
  for ((i = 0; i < SETTLE_SECONDS; i++)); do
    sleep 1
    systemctl is-active --quiet "$NAME" || return 1
    [ "$(systemctl show -p NRestarts --value "$NAME")" = "$restarts" ] || return 1
  done
}

install_node() {
  [ "$("$NODE_DIR/bin/node" -v 2>/dev/null)" = "v$NODE_VERSION" ] && return
  local arch file tmp
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) echo "Unsupported CPU: $(uname -m)" >&2; exit 1 ;;
  esac
  file="node-v$NODE_VERSION-linux-$arch.tar.xz"
  tmp="$(mktemp -d)"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$file" -o "$tmp/$file"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | grep " $file\$" | (cd "$tmp" && sha256sum -c --quiet -)
  rm -rf "$NODE_DIR.new" && mkdir -m 755 "$NODE_DIR.new"
  tar -xJf "$tmp/$file" -C "$NODE_DIR.new" --strip-components=1
  # Swapped in only once complete: the running Friday keeps using the old Node until it restarts.
  rm -rf "$NODE_DIR.old"
  if [ -d "$NODE_DIR" ]; then mv "$NODE_DIR" "$NODE_DIR.old"; fi
  mv "$NODE_DIR.new" "$NODE_DIR"
  rm -rf "$NODE_DIR.old" "$tmp"
}

# --ignore-scripts: every native module ships prebuilt binaries, and some npm versions try to compile
# better-sqlite3 from source anyway (which needs build tools the server shouldn't have to install).
install_deps() { (cd "$APP" && as_friday npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error); }

service_unit() {
  cat <<EOF
[Unit]
Description=Friday WhatsApp assistant
Wants=network-online.target
After=network-online.target

[Service]
User=$NAME
WorkingDirectory=$APP
ExecStart=$NODE_DIR/bin/node --max-old-space-size=192 --import tsx src/index.ts
Restart=always
RestartSec=10
# Matches src/index.ts's 80-second wait for running turns (including Claude Code) to finish cleanly before exit.
TimeoutStopSec=90

# Stay out of the way of the server's other apps. The JS heap cap sits well under MemoryHigh, so V8 collects garbage
# (or crashes and restarts) before the kernel starts squeezing the process. Squeezed at MemoryHigh with no swap, the
# kernel evicts Friday's code pages and reads them back from disk over and over: on 6 Nov 2026 that saturated the disk
# for four hours, slowed every app on the server and left Friday unresponsive. A little swap lets idle memory go there
# instead.
MemoryHigh=400M
MemoryMax=480M
MemorySwapMax=256M
OOMScoreAdjust=1000
Nice=10
CPUWeight=20
IOWeight=20

# Only Friday's own data is writable; other apps' files are hidden.
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$APP/data
InaccessiblePaths=-/var/www
# No kernel settings, modules, logs or devices, other users' processes are invisible, and files Friday writes are its
# own. /sys/fs/cgroup stays readable for the memory figures. Deliberately not MemoryDenyWriteExecute (V8's JIT writes
# the code it runs) nor SystemCallFilter (native modules and the Claude Code child process need calls a list would miss).
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
LockPersonality=true
RestrictSUIDSGID=true
PrivateDevices=true
ProtectProc=invisible
UMask=0077
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK

[Install]
WantedBy=multi-user.target
EOF
}

# Daily backup (scripts/backup.sh): reads Friday's data, writes only to the backup folder, needs no network.
backup_unit() {
  cat <<EOF
[Unit]
Description=Back up Friday's data

[Service]
Type=oneshot
User=$NAME
Environment=NODE=$NODE_DIR/bin/node
ExecStart=/bin/bash $APP/scripts/backup.sh
Nice=19
IOWeight=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
# data/ too: with Friday stopped, SQLite has to create the database's lock files before it can copy it.
ReadWritePaths=$HOME_DIR/backups $APP/data
InaccessiblePaths=-/var/www
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
LockPersonality=true
RestrictSUIDSGID=true
PrivateDevices=true
ProtectProc=invisible
UMask=0077
RestrictAddressFamilies=AF_UNIX
EOF
}

backup_timer() {
  cat <<EOF
[Unit]
Description=Back up Friday's data daily

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

write_unit() {
  service_unit > "$UNIT"
  backup_unit > "/etc/systemd/system/$NAME-backup.service"
  backup_timer > "/etc/systemd/system/$NAME-backup.timer"
  chmod 644 "$UNIT" "/etc/systemd/system/$NAME-backup.service" "/etc/systemd/system/$NAME-backup.timer"
  as_friday mkdir -p "$HOME_DIR/backups"
  chmod 700 "$HOME_DIR/backups"
  systemctl daemon-reload
  systemctl enable --quiet --now "$NAME-backup.timer"
}

# Puts the code back at the commit recorded before an update, reinstalls and restarts, then stops the script.
roll_back() {
  echo "The update failed: $2. Going back to ${1:0:7}…" >&2
  as_friday git -C "$APP" reset --keep --quiet "$1"
  try_steps install_deps write_unit
  systemctl restart "$NAME"
  if [ "$STEPS_STATUS" = 0 ] && settled; then
    echo "Friday is back on the version it ran before, and running. Nothing was updated." >&2
  else
    echo "Going back didn't work cleanly either. Look at the log: sudo $0 logs" >&2
  fi
  exit 1
}

update_friday() {
  local before
  before="$(as_friday git -C "$APP" rev-parse HEAD)"
  as_friday git -C "$APP" pull --ff-only --quiet
  try_steps install_node install_deps write_unit
  [ "$STEPS_STATUS" = 0 ] || roll_back "$before" "installing it went wrong"
  systemctl restart "$NAME"
  settled || roll_back "$before" "Friday didn't stay running after the restart"
  echo "Updated to $(as_friday git -C "$APP" log -1 --format='%h (%s)') and restarted."
}

# A backup holds data/friday.db, data/whatsapp-auth/ and .env, and nothing else: anything that would land elsewhere,
# and any link, is refused before Friday is touched.
check_backup() {
  local names types bad
  names="$(tar -tzf "$1")" || { echo "That isn't a backup Friday can read." >&2; return 1; }
  types="$(tar -tvzf "$1" | cut -c1 | sort -u | tr -d '\n')"
  [[ "$types" =~ ^[-d]+$ ]] || { echo "The backup holds links or special files, so it isn't restored." >&2; return 1; }
  bad="$(grep -Ev '^\./(\.env|data/?|data/friday\.db|data/whatsapp-auth(/[^/]+)*/?)?$' <<<"$names" || true)"
  bad+="$(grep -E '(^|/)\.\.(/|$)' <<<"$names" || true)"
  [ -z "$bad" ] || { echo "The backup holds files outside data/ and .env, so it isn't restored:" >&2; echo "$bad" >&2; return 1; }
  grep -qx '\./data/friday\.db' <<<"$names" || { echo "The backup has no database (data/friday.db)." >&2; return 1; }
}

# Stops Friday, sets the current database (with its write-ahead files, which SQLite would otherwise replay over the
# restored copy), WhatsApp login and .env aside, puts the backup's in their place and starts Friday again.
restore_backup() {
  local file="$1" identity="${2:-}" aside
  [ -f "$file" ] || { echo "There's no backup at $file." >&2; return 1; }
  RESTORE_WORK="$(mktemp -d)"
  trap 'rm -rf "$RESTORE_WORK"' EXIT
  if [[ "$file" == *.age ]]; then
    command -v age >/dev/null || { echo "This backup is encrypted with age, which isn't installed here (apt install age)." >&2; return 1; }
    [ -f "$identity" ] || { echo "This backup is encrypted. Add the file with its private key: sudo $0 restore $file <key file>" >&2; return 1; }
    age -d -i "$identity" -o "$RESTORE_WORK/backup.tar.gz" "$file"
  else
    cp "$file" "$RESTORE_WORK/backup.tar.gz"
  fi
  check_backup "$RESTORE_WORK/backup.tar.gz"
  mkdir "$RESTORE_WORK/files"
  tar -xzf "$RESTORE_WORK/backup.tar.gz" -C "$RESTORE_WORK/files" --no-same-owner

  systemctl stop "$NAME"
  aside="$HOME_DIR/before-restore-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$aside/data"
  for part in data/friday.db data/friday.db-wal data/friday.db-shm data/whatsapp-auth .env; do
    if [ -e "$APP/$part" ]; then mv "$APP/$part" "$aside/$part"; fi
  done
  mkdir -p "$APP/data"
  cp -a "$RESTORE_WORK/files/data/." "$APP/data/"
  if [ -f "$RESTORE_WORK/files/.env" ]; then
    cp "$RESTORE_WORK/files/.env" "$ENV"
  elif [ -f "$aside/.env" ]; then
    cp "$aside/.env" "$ENV"
  fi
  chown -R "$NAME:$NAME" "$APP/data"
  chmod 700 "$APP/data"
  protect_env
  systemctl start "$NAME"
  echo "What the backup replaced is in $aside: delete it once Friday works."
  if settled; then
    echo "Restored $file. Friday is running."
  else
    echo "Restored $file, but Friday didn't stay running. Look at the log: sudo $0 logs" >&2
    return 1
  fi
}

# WEB_PORT from .env (Friday's own pages listen there), or Friday's default.
web_port() {
  local port=""
  if [ -f "$ENV" ]; then port="$(sed -n 's/^WEB_PORT=//p' "$ENV" | tail -n 1 | tr -d "\"' \r")"; fi
  port="${port:-3210}"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] || { echo "WEB_PORT in $ENV isn't a port number: $port" >&2; return 1; }
  echo "$port"
}

# The static page, served the same way over HTTP (before there is a certificate) and HTTPS.
static_site() {
  cat <<EOF
    root $1;
    index index.html;
    error_page 404 /404.html;

    gzip_static on;
    gzip_vary on;

    # Repeated in each location that sets a header: nginx drops these as soon as a location has its own add_header.
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy strict-origin-when-cross-origin always;

    location ^~ /_astro/ {
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        add_header X-Content-Type-Options nosniff always;
        add_header Referrer-Policy strict-origin-when-cross-origin always;
        try_files \$uri =404;
    }

    location / {
        add_header Cache-Control "no-cache" always;
        add_header X-Content-Type-Options nosniff always;
        add_header Referrer-Policy strict-origin-when-cross-origin always;
        try_files \$uri \$uri/ =404;
    }
EOF
}

# Friday's own pages (the privacy policy, sign-in redirects, the dashboard): only ever inside the HTTPS server.
friday_pages() {
  cat <<EOF
    location = /privacy {
        limit_except GET { deny all; }
        proxy_pass http://127.0.0.1:$1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
    location ^~ /oauth/ {
        limit_except GET { deny all; }
        proxy_pass http://127.0.0.1:$1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }

    # The dashboard. Friday sends its own security headers there, and any add_header in a location stops nginx from
    # adding the server-level ones on top of them: these add only the one Friday leaves to nginx.
    location = /admin {
        limit_except GET POST { deny all; }
        client_max_body_size 16k;
        add_header Cross-Origin-Resource-Policy same-origin always;
        proxy_pass http://127.0.0.1:$1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Real-IP \$remote_addr;
    }
    location ^~ /admin/ {
        limit_except GET POST { deny all; }
        client_max_body_size 16k;
        add_header Cross-Origin-Resource-Policy same-origin always;
        proxy_pass http://127.0.0.1:$1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Real-IP \$remote_addr;
    }
EOF
}

# Friday's nginx site for <domain> <web root> <Friday's port> <https|http-only>. Don't add http2 to a listen line here:
# on this nginx it would switch every site on the socket.
nginx_site() {
  local domain="$1" root="$2" port="$3" mode="$4" live="$LETSENCRYPT/live/$1"
  if [ "$mode" = http-only ]; then
    cat <<EOF
# Only until Certbot has a certificate: the static page over HTTP, and none of Friday's own pages.
server {
    listen 80;
    listen [::]:80;
    server_name $domain www.$domain;

$(static_site "$root")
}
EOF
    return
  fi
  cat <<EOF
# Port 80 only sends people to HTTPS. A location, not a server-level return, so the exact location Certbot adds while
# renewing still answers its check.
server {
    listen 80;
    listen [::]:80;
    server_name $domain www.$domain;

    location / {
        return 301 https://\$host\$request_uri;
    }
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name $domain www.$domain;

    ssl_certificate $live/fullchain.pem;
    ssl_certificate_key $live/privkey.pem;
EOF
  if [ -f "$LETSENCRYPT/options-ssl-nginx.conf" ]; then echo "    include $LETSENCRYPT/options-ssl-nginx.conf;"; fi
  if [ -f "$LETSENCRYPT/ssl-dhparams.pem" ]; then echo "    ssl_dhparam $LETSENCRYPT/ssl-dhparams.pem;"; fi
  cat <<EOF

$(static_site "$root")

$(friday_pages "$port")
}
EOF
}

# Writes Friday's nginx site (and no other) and reloads nginx, or puts the previous site back if nginx rejects it.
apply_site() {
  local site="$NGINX/sites-available/$NAME" previous
  previous="$(mktemp)"
  if [ -f "$site" ]; then cp "$site" "$previous"; fi
  printf '%s\n' "$1" > "$site"
  chmod 644 "$site"
  ln -sf "$site" "$NGINX/sites-enabled/$NAME"
  if ! nginx -t; then
    if [ -s "$previous" ]; then cp "$previous" "$site"; else rm -f "$site" "$NGINX/sites-enabled/$NAME"; fi
    rm -f "$previous"
    echo "nginx rejected the new site, so the old one is back and nothing changed." >&2
    exit 1
  fi
  rm -f "$previous"
  systemctl reload nginx
}

# The website over HTTPS. Its own nginx site, so the server's other sites aren't touched. The page itself is static,
# copied in by scripts/deploy-website.sh; only Friday's own pages (Google's sign-in, the privacy policy, the
# dashboard) reach Friday, and only over HTTPS.
web_setup() {
  local domain="$1" root="$WEB_ROOT" port
  port="$(web_port)"
  mkdir -p "$root"
  chmod 755 "$root"
  chown -R "${SUDO_USER:-root}:www-data" "$root"
  if [ ! -f "$LETSENCRYPT/live/$domain/fullchain.pem" ]; then
    # First time: the static page over HTTP while Certbot proves the domain. certonly leaves the site to this script;
    # the hook makes nginx pick up each renewed certificate.
    apply_site "$(nginx_site "$domain" "$root" "$port" http-only)"
    certbot certonly --nginx --cert-name "$domain" -d "$domain" -d "www.$domain" --non-interactive \
      --deploy-hook "systemctl reload nginx" || {
      echo "Certbot couldn't get a certificate. Only the static page is up, over HTTP; Friday's own pages stay off until this works." >&2
      exit 1
    }
  fi
  apply_site "$(nginx_site "$domain" "$root" "$port" https)"
  echo "https://$domain is ready."
}

# The current folder of whoever ran the script, for paths they typed (the script itself runs from /).
CALLER_DIR="$PWD"
from_caller() { (cd "$CALLER_DIR" && realpath -m -- "$1"); }

main() {
  [ "$(id -u)" = 0 ] || { echo "Run with sudo." >&2; exit 1; }
  cd / # the friday user can't read the caller's home directory

  case "${1:-}" in
    install)
      id "$NAME" &>/dev/null || useradd --system --home-dir "$HOME_DIR" --create-home --shell /usr/sbin/nologin "$NAME"
      install_node
      [ -d "$APP/.git" ] || as_friday git clone --quiet "$REPO" "$APP"
      install_deps
      as_friday mkdir -p "$APP/data"
      chmod 700 "$APP/data"
      write_unit
      systemctl enable --quiet "$NAME"
      if [ -f "$ENV" ]; then
        protect_env
        systemctl restart "$NAME"
        echo "Friday is running. Watch it with: sudo $0 logs"
      else
        echo "Installed. Put your .env in $ENV, then: sudo $0 restart (it makes the file readable by $NAME only)"
      fi
      ;;
    update)
      update_friday
      ;;
    restart)
      protect_env
      systemctl restart "$NAME"
      echo "Restarted."
      ;;
    web)
      web_setup "${2:?Usage: sudo $0 web <domain>}"
      ;;
    google)
      # Sets up Google sign-in. Reads the secret without showing it; the token key is made here and never printed.
      DOMAIN="${2:?Usage: sudo $0 google <domain>}"
      read -r -p "Google client ID: " CLIENT_ID
      read -r -s -p "Google client secret (hidden): " CLIENT_SECRET
      echo
      set_env PUBLIC_URL "https://$DOMAIN"
      set_env GOOGLE_CLIENT_ID "$CLIENT_ID"
      set_env GOOGLE_CLIENT_SECRET "$CLIENT_SECRET"
      # Replacing an existing key would make everyone's saved tokens unreadable.
      grep -q '^GOOGLE_TOKEN_KEY=[0-9a-f]\{64\}$' "$ENV" || set_env GOOGLE_TOKEN_KEY "$(openssl rand -hex 32)"
      systemctl restart "$NAME"
      echo "Google sign-in is on. Friday restarted."
      ;;
    spotify)
      # Sets up Spotify sign-in, after `google` (it shares PUBLIC_URL and the token key). Reads the secret without showing it.
      grep -q '^PUBLIC_URL=https://' "$ENV" || { echo "Run '$0 google <domain>' first." >&2; exit 1; }
      read -r -p "Spotify client ID: " CLIENT_ID
      read -r -s -p "Spotify client secret (hidden): " CLIENT_SECRET
      echo
      set_env SPOTIFY_CLIENT_ID "$CLIENT_ID"
      set_env SPOTIFY_CLIENT_SECRET "$CLIENT_SECRET"
      grep -q '^GOOGLE_TOKEN_KEY=[0-9a-f]\{64\}$' "$ENV" || set_env GOOGLE_TOKEN_KEY "$(openssl rand -hex 32)"
      systemctl restart "$NAME"
      echo "Spotify sign-in is on. Friday restarted."
      ;;
    shopee)
      # Sets up Shopee shop linking, after `google` (it shares PUBLIC_URL and the token key). Reads the key without showing
      # it. Add "sandbox" to use Shopee's test environment until the app is live.
      grep -q '^PUBLIC_URL=https://' "$ENV" || { echo "Run '$0 google <domain>' first." >&2; exit 1; }
      read -r -p "Shopee partner ID: " PARTNER_ID
      read -r -s -p "Shopee partner key (hidden): " PARTNER_KEY
      echo
      set_env SHOPEE_PARTNER_ID "$PARTNER_ID"
      set_env SHOPEE_PARTNER_KEY "$PARTNER_KEY"
      if [ "${2:-}" = sandbox ]; then
        set_env SHOPEE_API_URL "https://openplatform.sandbox.test-stable.shopee.sg"
      else
        set_env SHOPEE_API_URL "https://partner.shopeemobile.com"
      fi
      grep -q '^GOOGLE_TOKEN_KEY=[0-9a-f]\{64\}$' "$ENV" || set_env GOOGLE_TOKEN_KEY "$(openssl rand -hex 32)"
      systemctl restart "$NAME"
      echo "Shopee shop linking is on. Friday restarted."
      ;;
    admin)
      # The dashboard's sign-in at PUBLIC_URL/admin; run it again to change the password. .env keeps only a scrypt hash
      # of the password, and a new one signs every browser out. Neither the password nor its hash is ever shown.
      grep -q '^PUBLIC_URL=https://' "$ENV" || {
        echo "The dashboard needs Friday's HTTPS address in $ENV (PUBLIC_URL=https://…): set up '$0 web <domain>' and '$0 google <domain>' first." >&2
        exit 1
      }
      CURRENT="$(grep '^ADMIN_USER=' "$ENV" | tail -n 1 | cut -d= -f2- || true)"
      read -r -p "Dashboard username${CURRENT:+ [$CURRENT]}: " ADMIN_NAME
      ADMIN_NAME="${ADMIN_NAME:-$CURRENT}"
      [[ "$ADMIN_NAME" =~ ^[A-Za-z0-9._@-]{2,40}$ ]] || { echo "Use 2 to 40 letters, digits, dots, dashes, underscores or @. Nothing changed." >&2; exit 1; }
      # IFS= keeps spaces at either end: the browser sends the password exactly as typed.
      IFS= read -r -s -p "New password (hidden, at least 10 characters): " PASSWORD
      echo
      IFS= read -r -s -p "The same password again: " AGAIN
      echo
      [ "$PASSWORD" = "$AGAIN" ] || { echo "The passwords don't match. Nothing changed." >&2; exit 1; }
      [ "${#PASSWORD}" -ge 10 ] || { echo "Use at least 10 characters. Nothing changed." >&2; exit 1; }
      # From the app folder, where tsx is installed (this script runs from /).
      HASH="$(cd "$APP" && printf '%s' "$PASSWORD" | as_friday "$NODE_DIR/bin/node" --import tsx src/admin/password.ts)" || HASH=""
      unset PASSWORD AGAIN
      [[ "$HASH" == scrypt:* ]] || { echo "Couldn't hash the password. Nothing changed." >&2; exit 1; }
      set_env ADMIN_USER "$ADMIN_NAME"
      set_env ADMIN_PASSWORD_HASH "$HASH"
      systemctl restart "$NAME"
      URL="$(grep '^PUBLIC_URL=' "$ENV" | tail -n 1 | cut -d= -f2-)"
      echo "Dashboard sign-in saved for $ADMIN_NAME. Friday restarted, so every browser that was signed in is signed out."
      echo "Open ${URL%/}/admin"
      ;;
    ai-provider)
      # Switches Claude provider between anthropic-api and claude-agent-sdk, adjusting systemd's memory drop-in cleanly.
      PROVIDER="${2:?Usage: sudo $0 ai-provider <anthropic-api|claude-agent-sdk> [fallback]}"
      FALLBACK="${3:-}"
      DROPIN_DIR="/etc/systemd/system/$NAME.service.d"
      DROPIN="$DROPIN_DIR/claude-agent.conf"
      case "$PROVIDER" in
        claude-agent-sdk)
          AVAIL_MB="$(awk '/MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null || echo 0)"
          if [ "$AVAIL_MB" -gt 0 ] && [ "$AVAIL_MB" -lt 450 ]; then
            echo "Warning: only ${AVAIL_MB} MB RAM available; claude-agent-sdk needs ~300 MB per turn." >&2
          fi
          mkdir -p "$DROPIN_DIR"
          chmod 755 "$DROPIN_DIR"
          printf '[Service]\nMemoryHigh=800M\nMemoryMax=900M\n' > "$DROPIN"
          chmod 644 "$DROPIN"
          set_env FRIDAY_AI_PROVIDER claude-agent-sdk
          [ -n "$FALLBACK" ] && set_env FRIDAY_AI_FALLBACK "$FALLBACK"
          systemctl daemon-reload
          systemctl restart "$NAME"
          echo "Switched to claude-agent-sdk (MemoryHigh=800M, MemoryMax=900M)."
          ;;
        anthropic-api)
          rm -f "$DROPIN"
          set_env FRIDAY_AI_PROVIDER anthropic-api
          [ -n "$FALLBACK" ] && set_env FRIDAY_AI_FALLBACK "$FALLBACK"
          systemctl daemon-reload
          systemctl restart "$NAME"
          echo "Switched to anthropic-api (default memory cap)."
          ;;
        *)
          echo "Unknown provider '$PROVIDER'. Use anthropic-api or claude-agent-sdk." >&2
          exit 1
          ;;
      esac
      ;;
    logs)
      journalctl -u "$NAME" -n 50 -f -o cat
      ;;
    backup)
      if ! systemctl start "$NAME-backup.service"; then
        journalctl -u "$NAME-backup" -n 15 -o cat >&2
        echo "The backup failed (the log is above)." >&2
        exit 1
      fi
      journalctl -u "$NAME-backup" -n 1 -o cat
      ;;
    restore)
      restore_backup "$(from_caller "${2:?Usage: sudo $0 restore <backup file> [age key file]}")" "${3:+$(from_caller "$3")}"
      ;;
    uninstall)
      systemctl disable --now "$NAME" "$NAME-backup.timer" 2>/dev/null || true
      rm -f "$UNIT" "/etc/systemd/system/$NAME-backup.service" "/etc/systemd/system/$NAME-backup.timer"
      systemctl daemon-reload
      echo "Friday's service is removed. Its files are still in $HOME_DIR."
      ;;
    *)
      echo "Usage: sudo $0 install|update|restart|logs|backup|restore|web|google|spotify|shopee|admin|ai-provider|uninstall" >&2
      exit 1
      ;;
  esac
}

# test/ops.test.ts sources this file to check its pieces without root; run as a command, it does the work.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
