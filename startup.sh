#!/usr/bin/env bash
# ==============================================================================
# Abstracts: Research Hub — Full-Stack Startup Script
#
# University Server (production):
#   sudo bash startup.sh [--build] [--restart] [--install-missing] [--user <linux-user>]
#   Starts: mongod -> redis-server -> dist/ (if missing) -> PM2 -> nginx -> cloudflared
#
# Local PC Testing (keeps server/.env Atlas config & system /etc/nginx untouched):
#   bash startup.sh --local [--build] [--restart]
#   Starts: local PM2 cluster (127.0.0.1 MongoDB + Redis) -> user-space Nginx :8080
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$SCRIPT_DIR"
FORCE_BUILD=0
FORCE_RESTART=0
INSTALL_MISSING=0
LOCAL_MODE=0
LOCAL_PORT=8080
APP_USER=""

log()  { printf '\n\033[1;34m[startup]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --build)            FORCE_BUILD=1; shift ;;
    --restart)          FORCE_RESTART=1; shift ;;
    --install-missing)  INSTALL_MISSING=1; shift ;;
    --local)            LOCAL_MODE=1; shift ;;
    --user)             APP_USER="${2:-}"; shift 2 ;;
    -h|--help)          sed -n '2,14p' "$0"; exit 0 ;;
    *)                  err "Unknown option: $1 (use --help)" ;;
  esac
done

ENV_FILE="${APP_DIR}/server/.env"
[[ -f "$ENV_FILE" ]] || err "Missing ${ENV_FILE}. Run setup-university-server.sh or create server/.env first."

get_env_val() {
  local key="$1"
  grep -E "^${key}=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- | sed -E 's/^["'\'']|["'\'']$//g' || true
}

# ── Local PC Test Mode (--local) ───────────────────────────────────────────────
if [[ "$LOCAL_MODE" -eq 1 ]]; then
  command -v node >/dev/null 2>&1 || err "node not found on PATH."
  command -v pm2 >/dev/null 2>&1 || err "pm2 not found on PATH."
  command -v nginx >/dev/null 2>&1 || err "nginx not found on PATH."

  # Ensure local MongoDB & Redis are reachable
  if command -v mongosh >/dev/null 2>&1; then
    mongosh --quiet --eval "db.runCommand({ ping: 1 })" >/dev/null 2>&1 || \
      err "Local MongoDB is not running on 127.0.0.1:27017. Start it with: sudo systemctl start mongod"
    log "Local MongoDB (127.0.0.1:27017) is reachable."
  fi

  REDIS_READY=0
  if command -v redis-cli >/dev/null 2>&1 && redis-cli ping 2>/dev/null | grep -q PONG; then
    REDIS_READY=1
    log "Local Redis (127.0.0.1:6379) responded PONG."
  else
    warn "Local Redis is not running; starting PM2 in single-process fork mode."
  fi

  if [[ "$FORCE_BUILD" -eq 1 || ! -f "${APP_DIR}/dist/index.html" ]]; then
    log "Building frontend in ${APP_DIR}..."
    (cd "$APP_DIR" && ([ -d node_modules ] || npm ci) && npm run build)
  fi

  if [[ ! -d "${APP_DIR}/server/node_modules" ]]; then
    log "Installing backend dependencies..."
    (cd "${APP_DIR}/server" && npm ci --omit=dev)
  fi

  LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  ORIGINS="http://localhost:${LOCAL_PORT}"
  if [[ -n "$LAN_IP" ]]; then
    ORIGINS="${ORIGINS},http://${LAN_IP}:${LOCAL_PORT}"
  fi

  LOCAL_RUN_DIR="/tmp/abstracts-local"
  mkdir -p "${LOCAL_RUN_DIR}/nginx/client_body" "${LOCAL_RUN_DIR}/nginx/proxy" \
    "${LOCAL_RUN_DIR}/nginx/fastcgi" "${LOCAL_RUN_DIR}/nginx/uwsgi" "${LOCAL_RUN_DIR}/nginx/scgi"

  ECO_FILE="${LOCAL_RUN_DIR}/ecosystem.local.config.cjs"
  if [[ "$REDIS_READY" -eq 1 ]]; then
    EXEC_MODE="cluster"
    INSTANCES=2
    REDIS_LINE="REDIS_URL: 'redis://127.0.0.1:6379',"
  else
    EXEC_MODE="fork"
    INSTANCES=1
    REDIS_LINE=""
  fi

  cat > "$ECO_FILE" <<EOF
module.exports = {
  apps: [
    {
      name: 'abstracts-api',
      script: './index.js',
      cwd: '${APP_DIR}/server',
      exec_mode: '${EXEC_MODE}',
      instances: ${INSTANCES},
      env: {
        NODE_ENV: 'production',
        PORT: '3001',
        MONGO_URI: 'mongodb://127.0.0.1:27017/abstracts',
        ${REDIS_LINE}
        FRONTEND_URL: '${ORIGINS}',
      },
    },
  ],
};
EOF

  log "Starting PM2 (${EXEC_MODE} x${INSTANCES}) using local MongoDB${REDIS_READY:+ + Redis}..."
  if [[ "$FORCE_RESTART" -eq 1 ]]; then
    pm2 delete abstracts-api >/dev/null 2>&1 || true
  fi
  pm2 startOrReload "$ECO_FILE" --update-env
  pm2 save >/dev/null

  NGINX_CONF="${LOCAL_RUN_DIR}/nginx.conf"
  cat > "$NGINX_CONF" <<EOF
worker_processes 1;
pid ${LOCAL_RUN_DIR}/nginx/nginx.pid;
error_log ${LOCAL_RUN_DIR}/nginx/error.log warn;

events {
    worker_connections 1024;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;

    access_log ${LOCAL_RUN_DIR}/nginx/access.log;
    client_body_temp_path ${LOCAL_RUN_DIR}/nginx/client_body;
    proxy_temp_path       ${LOCAL_RUN_DIR}/nginx/proxy;
    fastcgi_temp_path     ${LOCAL_RUN_DIR}/nginx/fastcgi;
    uwsgi_temp_path       ${LOCAL_RUN_DIR}/nginx/uwsgi;
    scgi_temp_path        ${LOCAL_RUN_DIR}/nginx/scgi;

    sendfile on;
    keepalive_timeout 65;

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml application/xml+rss text/javascript image/svg+xml;

    server {
        listen ${LOCAL_PORT};
        server_name localhost;

        root ${APP_DIR}/dist;
        index index.html;
        client_max_body_size 10M;

        location /api/ {
            proxy_pass http://127.0.0.1:3001;
            proxy_http_version 1.1;
            proxy_set_header Host \$host;
            proxy_set_header X-Real-IP \$remote_addr;
            proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto \$scheme;
            proxy_read_timeout 120s;
        }

        location /assets/ {
            expires 1y;
            add_header Cache-Control "public, immutable";
            try_files \$uri =404;
        }

        location / {
            try_files \$uri \$uri/ /index.html;
        }
    }
}
EOF

  nginx -t -e "${LOCAL_RUN_DIR}/nginx/error.log" -c "$NGINX_CONF"
  if ss -tln 2>/dev/null | grep -q ":${LOCAL_PORT} "; then
    if [[ "$FORCE_RESTART" -eq 1 ]]; then
      if [[ -s "${LOCAL_RUN_DIR}/nginx/nginx.pid" ]] && kill -0 "$(cat "${LOCAL_RUN_DIR}/nginx/nginx.pid")" 2>/dev/null; then
        nginx -s reload -e "${LOCAL_RUN_DIR}/nginx/error.log" -c "$NGINX_CONF"
      else
        for pidfile in /tmp/nginx-abstracts/nginx.pid "${LOCAL_RUN_DIR}/nginx/nginx.pid"; do
          if [[ -s "$pidfile" ]]; then
            kill -QUIT "$(cat "$pidfile")" 2>/dev/null || true
          fi
        done
        for _ in {1..10}; do
          ss -tln 2>/dev/null | grep -q ":${LOCAL_PORT} " || break
          sleep 0.3
        done
        nginx -e "${LOCAL_RUN_DIR}/nginx/error.log" -c "$NGINX_CONF"
      fi
    else
      log "Nginx is already listening on :${LOCAL_PORT} (pass --restart to reload)."
    fi
  else
    nginx -e "${LOCAL_RUN_DIR}/nginx/error.log" -c "$NGINX_CONF"
  fi

  for _ in {1..15}; do
    if curl -fsS "http://127.0.0.1:${LOCAL_PORT}/api/health" >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done

  curl -fsS "http://127.0.0.1:${LOCAL_PORT}/api/health" && echo ""
  pm2 status
  log "✅ Local test server ready at http://localhost:${LOCAL_PORT}${LAN_IP:+ (and http://${LAN_IP}:${LOCAL_PORT})}"
  exit 0
fi

# ── University Server Production Mode ──────────────────────────────────────────
[[ $EUID -eq 0 ]] || err "Run with sudo/root on the university server (or use --local for local PC testing): sudo bash $0"

# Auto-detect the non-root user that owns APP_DIR / PM2
if [[ -z "$APP_USER" ]]; then
  if id abstracts >/dev/null 2>&1 && [[ "$(stat -c '%U' "$APP_DIR")" == "abstracts" ]]; then
    APP_USER="abstracts"
  else
    DIR_OWNER="$(stat -c '%U' "$APP_DIR")"
    if [[ "$DIR_OWNER" != "root" ]] && id "$DIR_OWNER" >/dev/null 2>&1; then
      APP_USER="$DIR_OWNER"
    elif [[ -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
      APP_USER="$SUDO_USER"
    else
      err "Could not determine non-root PM2 user. Pass --user <username>."
    fi
  fi
fi

run_as_app() {
  su - "$APP_USER" -s /bin/bash -c "[ -s \"\$HOME/.nvm/nvm.sh\" ] && . \"\$HOME/.nvm/nvm.sh\"; export PATH=\"\$PATH:/usr/local/bin:/usr/bin\"; $*"
}

MONGO_URI_VAL="$(get_env_val MONGO_URI)"
REDIS_URL_VAL="$(get_env_val REDIS_URL)"
FRONTEND_URL_VAL="$(get_env_val FRONTEND_URL)"
PORT_VAL="$(get_env_val PORT)"
PORT_VAL="${PORT_VAL:-3001}"

# ── 1. MongoDB ─────────────────────────────────────────────────────────────────
if [[ -z "$MONGO_URI_VAL" || "$MONGO_URI_VAL" == *"127.0.0.1"* || "$MONGO_URI_VAL" == *"localhost"* ]]; then
  if ! command -v mongod >/dev/null 2>&1; then
    if [[ "$INSTALL_MISSING" -eq 1 ]]; then
      log "MongoDB not found; installing MongoDB 8.0..."
      apt-get update -y && apt-get install -y curl gnupg lsb-release
      CODENAME=$(lsb_release -cs)
      DISTRO_ID=$(. /etc/os-release && echo "${ID:-ubuntu}")
      curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc | \
        gpg --yes -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor
      if [[ "$DISTRO_ID" == "debian" ]]; then
        echo "deb [ signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/debian ${CODENAME}/mongodb-org/8.0 main" \
          > /etc/apt/sources.list.d/mongodb-org-8.0.list
      else
        echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu ${CODENAME}/mongodb-org/8.0 multiverse" \
          > /etc/apt/sources.list.d/mongodb-org-8.0.list
      fi
      apt-get update -y && apt-get install -y mongodb-org
      systemctl enable --now mongod
    else
      err "Local MONGO_URI is configured, but mongod is not installed. Run setup-university-server.sh or re-run: sudo bash $0 --install-missing"
    fi
  fi

  if systemctl list-unit-files mongod.service >/dev/null 2>&1; then
    log "Starting local MongoDB (mongod)..."
    systemctl start mongod
    systemctl is-active --quiet mongod || err "mongod failed to start."
  fi
else
  log "Using remote MongoDB (skipping local mongod start)."
fi

# ── 2. Redis ───────────────────────────────────────────────────────────────────
REDIS_READY=0
if [[ -n "$REDIS_URL_VAL" ]]; then
  if ! command -v redis-server >/dev/null 2>&1 && [[ "$INSTALL_MISSING" -eq 1 ]]; then
    log "Redis not found; installing redis-server..."
    apt-get update -y && apt-get install -y redis-server
    systemctl enable --now redis-server
  fi

  if systemctl list-unit-files redis-server.service >/dev/null 2>&1; then
    log "Starting local Redis (redis-server)..."
    systemctl start redis-server
    if command -v redis-cli >/dev/null 2>&1 && redis-cli ping | grep -q PONG; then
      REDIS_READY=1
      log "Redis responded PONG."
    else
      warn "Redis did not respond PONG; backend will fall back to in-memory stores."
    fi
  elif command -v redis-cli >/dev/null 2>&1 && redis-cli ping >/dev/null 2>&1; then
    REDIS_READY=1
  else
    warn "REDIS_URL is set (${REDIS_URL_VAL}) but redis-server.service was not found."
  fi
else
  log "REDIS_URL not set in server/.env; running in single-process fork mode."
fi

# ── 3. Frontend Build ──────────────────────────────────────────────────────────
if [[ "$FORCE_BUILD" -eq 1 || ! -f "${APP_DIR}/dist/index.html" ]]; then
  log "Building frontend in ${APP_DIR}..."
  run_as_app "cd '${APP_DIR}' && ([ -d node_modules ] || npm ci) && npm run build"
fi

if [[ ! -d "${APP_DIR}/server/node_modules" ]]; then
  log "Installing backend dependencies..."
  run_as_app "cd '${APP_DIR}/server' && npm ci --omit=dev"
fi

# ── 4. Backend API via PM2 ─────────────────────────────────────────────────────
log "Starting backend API (abstracts-api) as user '${APP_USER}'..."
if run_as_app "pm2 describe abstracts-api >/dev/null 2>&1"; then
  if [[ "$FORCE_RESTART" -eq 1 ]] || ! run_as_app "pm2 jlist | grep -q '\"status\":\"online\"'"; then
    run_as_app "cd '${APP_DIR}/server' && pm2 reload abstracts-api --update-env || pm2 restart abstracts-api --update-env"
  else
    log "abstracts-api is already online (pass --restart to reload)."
  fi
else
  if [[ "$REDIS_READY" -eq 1 ]]; then
    run_as_app "cd '${APP_DIR}/server' && pm2 start index.js --name abstracts-api -i max"
  else
    run_as_app "cd '${APP_DIR}/server' && pm2 start index.js --name abstracts-api"
  fi
fi
run_as_app "pm2 save"

# ── 5. Nginx Reverse Proxy ─────────────────────────────────────────────────────
if command -v nginx >/dev/null 2>&1 && systemctl list-unit-files nginx.service >/dev/null 2>&1; then
  log "Validating and starting Nginx..."
  nginx -t
  systemctl start nginx
  if [[ "$FORCE_RESTART" -eq 1 ]]; then
    systemctl reload nginx
  fi
else
  warn "nginx.service not found; skipping Nginx start."
fi

# ── 6. Cloudflare Tunnel (optional) ────────────────────────────────────────────
if systemctl list-unit-files cloudflared.service 2>/dev/null | grep -q 'cloudflared.service'; then
  log "Starting Cloudflare Tunnel (cloudflared)..."
  systemctl start cloudflared
fi

# ── 7. Health Verification ─────────────────────────────────────────────────────
log "Verifying backend and proxy health..."
for _ in {1..15}; do
  if curl -fsS "http://127.0.0.1:${PORT_VAL}/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

curl -fsS "http://127.0.0.1:${PORT_VAL}/api/health" && echo ""

FIRST_HOST=$(printf '%s' "$FRONTEND_URL_VAL" | cut -d, -f1 | sed -E 's#^https?://##; s#/.*$##')
if [[ -n "$FIRST_HOST" ]] && systemctl is-active --quiet nginx; then
  if curl -fsS -k -H "Host: ${FIRST_HOST}" "http://127.0.0.1/api/health" >/dev/null 2>&1; then
    log "Nginx proxy check OK (Host: ${FIRST_HOST})."
  else
    CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "Host: ${FIRST_HOST}" "http://127.0.0.1/api/health" || echo "000")
    log "Nginx HTTP status for ${FIRST_HOST}: ${CODE}"
  fi
fi

run_as_app "pm2 status"
log "✅ All Abstracts services are up."
