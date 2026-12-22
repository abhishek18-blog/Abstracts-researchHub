#!/usr/bin/env bash
# ==============================================================================
# Abstracts: Research Hub — One-Command University Bare-Metal Server Installer
# Target OS: Ubuntu 22.04 / 24.04 or Debian 12 (systemd)
#
# Implements deploy_guideliness.md + UNI_SERVER_DO_AND_DONT.md:
#   - System packages, Node.js 20 LTS, PM2 + pm2-logrotate, Nginx, UFW
#   - Local MongoDB 8.0 with auth + daily backup cron (or MongoDB Atlas)
#   - Local Redis bound to 127.0.0.1 (shared rate limits, search cache, Pub/Sub)
#   - Dedicated non-root deploy user, repo clone, secure .env templates
#   - Frontend production build + PM2 cluster startup on boot (fork if --no-redis)
#   - Nginx reverse proxy (/api/ -> 127.0.0.1:3001, SPA fallback, 10MB body)
#   - HTTPS via Certbot or custom University IT SSL certificate
#   - Auto-deploy script (/usr/local/bin/deploy-abstracts.sh) + optional cron poll
#
# Usage (run as root / sudo):
#   sudo bash setup-university-server.sh \
#     --domain abstracts.your-university.edu \
#     --email admin@your-university.edu
#
# Optional flags:
#   --domain <host>          Public or campus domain (required)
#   --email <email>          Admin email for Certbot Let's Encrypt
#   --repo <git-url>         Git repository URL
#   --branch <name>          Git branch to deploy (default: main)
#   --user <username>        Non-root Linux user (default: abstracts)
#   --app-dir <path>         Install path (default: /var/www/abstracts)
#   --db-mode <local|atlas>  Database mode (default: local)
#   --mongo-uri <uri>        MongoDB URI (required if --db-mode atlas)
#   --ssl-mode <mode>        certbot | custom | http-only (default: certbot)
#   --ssl-cert <path>        Path to .crt/.pem fullchain (if --ssl-mode custom)
#   --ssl-key <path>         Path to .key private key (if --ssl-mode custom)
#   --auto-deploy <mode>     cron | runner-prep | none (default: cron)
#   --no-redis               Skip Redis install and run PM2 in single-process fork mode
#   --skip-ufw               Skip UFW firewall changes
#   -h, --help               Show help
# ==============================================================================
set -euo pipefail

# ── Defaults ───────────────────────────────────────────────────────────────────
DOMAIN=""
CERTBOT_EMAIL=""
REPO_URL="https://github.com/abhishek18-blog/Abstracts-researchHub.git"
BRANCH="main"
APP_USER="abstracts"
APP_DIR="/var/www/abstracts"
DB_MODE="local"
ATLAS_MONGO_URI=""
SSL_MODE="certbot"
SSL_CERT=""
SSL_KEY=""
AUTO_DEPLOY="cron"
ENABLE_REDIS=1
SKIP_UFW=0

log()  { printf '\n\033[1;34m[setup]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '2,36p' "$0"
  exit 0
}

# ── Parse arguments ────────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)       DOMAIN="${2:-}"; shift 2 ;;
    --email)        CERTBOT_EMAIL="${2:-}"; shift 2 ;;
    --repo)         REPO_URL="${2:-}"; shift 2 ;;
    --branch)       BRANCH="${2:-}"; shift 2 ;;
    --user)         APP_USER="${2:-}"; shift 2 ;;
    --app-dir)      APP_DIR="${2:-}"; shift 2 ;;
    --db-mode)      DB_MODE="${2:-}"; shift 2 ;;
    --mongo-uri)    ATLAS_MONGO_URI="${2:-}"; shift 2 ;;
    --ssl-mode)     SSL_MODE="${2:-}"; shift 2 ;;
    --ssl-cert)     SSL_CERT="${2:-}"; shift 2 ;;
    --ssl-key)      SSL_KEY="${2:-}"; shift 2 ;;
    --auto-deploy)  AUTO_DEPLOY="${2:-}"; shift 2 ;;
    --no-redis)     ENABLE_REDIS=0; shift ;;
    --skip-ufw)     SKIP_UFW=1; shift ;;
    -h|--help)      usage ;;
    *)              err "Unknown option: $1 (use --help)" ;;
  esac
done

# ── Pre-flight checks ──────────────────────────────────────────────────────────
[[ $EUID -eq 0 ]] || err "Run this script with sudo or as root."
command -v apt-get >/dev/null 2>&1 || err "This script supports Ubuntu/Debian (apt-get required)."

if [[ -z "$DOMAIN" ]]; then
  if [[ -t 0 ]]; then
    read -rp "Enter server domain (e.g. abstracts.your-university.edu): " DOMAIN
  fi
fi
[[ -n "$DOMAIN" ]] || err "--domain is required."

case "$DB_MODE" in
  local|atlas) ;;
  *) err "--db-mode must be 'local' or 'atlas'." ;;
esac
if [[ "$DB_MODE" == "atlas" && -z "$ATLAS_MONGO_URI" ]]; then
  err "--mongo-uri is required when --db-mode atlas."
fi

case "$SSL_MODE" in
  certbot|custom|http-only) ;;
  *) err "--ssl-mode must be 'certbot', 'custom', or 'http-only'." ;;
esac
if [[ "$SSL_MODE" == "custom" ]]; then
  [[ -f "$SSL_CERT" && -f "$SSL_KEY" ]] || err "--ssl-cert and --ssl-key must point to existing files for --ssl-mode custom."
fi

case "$AUTO_DEPLOY" in
  cron|runner-prep|none) ;;
  *) err "--auto-deploy must be 'cron', 'runner-prep', or 'none'." ;;
esac

if [[ "$SSL_MODE" == "http-only" ]]; then
  SCHEME="http"
  warn "http-only selected: production Secure cookies and Web Crypto E2EE require HTTPS on non-localhost domains."
else
  SCHEME="https"
fi
FRONTEND_ORIGIN="${SCHEME}://${DOMAIN}"

# Helper to run commands as the non-root deploy user
run_as_app() {
  su - "$APP_USER" -s /bin/bash -c "$*"
}

# ── Step 1: System Updates, Firewall & Core Packages ───────────────────────────
log "Step 1/7: Installing system packages, Nginx, UFW, Node.js 20 LTS, and PM2..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get upgrade -y
PACKAGES=(curl git nginx ufw build-essential ca-certificates gnupg lsb-release openssl)
if [[ "$SSL_MODE" == "certbot" ]]; then
  PACKAGES+=(certbot python3-certbot-nginx)
fi
apt-get install -y "${PACKAGES[@]}"

# Install Node.js 20 LTS if missing or < v20
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR=$(node -v | sed -E 's/^v([0-9]+).*/\1/')
  if [[ "$NODE_MAJOR" -ge 20 ]]; then
    NEED_NODE=0
    log "Node.js $(node -v) already installed."
  fi
fi
if [[ "$NEED_NODE" -eq 1 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
log "Using Node $(node -v) and npm $(npm -v)"

# Install PM2 globally
if ! command -v pm2 >/dev/null 2>&1; then
  npm install -g pm2
fi

# Configure UFW firewall (only SSH + HTTP/HTTPS exposed)
if [[ "$SKIP_UFW" -eq 0 ]]; then
  ufw allow OpenSSH
  ufw allow 'Nginx Full'
  ufw --force enable
  ufw status
fi

# Create dedicated non-root deploy user and app directory
if ! id "$APP_USER" >/dev/null 2>&1; then
  adduser --disabled-password --gecos "" "$APP_USER"
fi
mkdir -p "$APP_DIR"
chown -R "$APP_USER:$APP_USER" "$APP_DIR"

# Install pm2-logrotate under APP_USER
run_as_app "pm2 install pm2-logrotate || true"
run_as_app "pm2 set pm2-logrotate:max_size 20M && pm2 set pm2-logrotate:retain 14"

# ── Step 2: Database Setup ─────────────────────────────────────────────────────
MONGO_CREDS_FILE="/root/.abstracts-mongo-admin.txt"
if [[ "$DB_MODE" == "local" ]]; then
  log "Step 2/7: Setting up local MongoDB 8.0 with authentication and daily backups..."
  CODENAME=$(lsb_release -cs)
  DISTRO_ID=$(. /etc/os-release && echo "${ID:-ubuntu}")
  if ! command -v mongod >/dev/null 2>&1; then
    curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc | \
      gpg --yes -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor
    if [[ "$DISTRO_ID" == "debian" ]]; then
      echo "deb [ signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/debian ${CODENAME}/mongodb-org/8.0 main" \
        > /etc/apt/sources.list.d/mongodb-org-8.0.list
    else
      echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu ${CODENAME}/mongodb-org/8.0 multiverse" \
        > /etc/apt/sources.list.d/mongodb-org-8.0.list
    fi
    apt-get update -y
    apt-get install -y mongodb-org
  fi
  systemctl enable --now mongod

  # Configure authenticated user only if authorization is not already enabled
  if ! grep -Eq '^\s*authorization:\s*enabled' /etc/mongod.conf; then
    MONGO_PASS=$(openssl rand -hex 24)
    mongosh --quiet --eval "
      db = db.getSiblingDB('admin');
      if (!db.getUser('abstractsAdmin')) {
        db.createUser({
          user: 'abstractsAdmin',
          pwd: '${MONGO_PASS}',
          roles: [{ role: 'readWrite', db: 'abstracts' }, { role: 'dbAdmin', db: 'abstracts' }]
        });
      }
    "
    cat > "$MONGO_CREDS_FILE" <<EOF
MONGO_USER=abstractsAdmin
MONGO_PASS=${MONGO_PASS}
EOF
    chmod 600 "$MONGO_CREDS_FILE"

    # Ensure bindIp 127.0.0.1 and enable authorization in /etc/mongod.conf
    python3 - <<'PYEOF'
from pathlib import Path
import re

conf_path = Path('/etc/mongod.conf')
text = conf_path.read_text()

if re.search(r'^\s*bindIp:', text, re.M):
    text = re.sub(r'^(\s*bindIp:).*$', r'\1 127.0.0.1', text, flags=re.M)
else:
    text += "\nnet:\n  port: 27017\n  bindIp: 127.0.0.1\n"

if re.search(r'^\s*security:\s*$', text, re.M):
    text = re.sub(r'^(\s*security:\s*)$', r'\1\n  authorization: enabled', text, flags=re.M)
else:
    text = re.sub(r'^#security:\s*$', 'security:\n  authorization: enabled', text, flags=re.M)
    if 'authorization: enabled' not in text:
        text += "\nsecurity:\n  authorization: enabled\n"

conf_path.write_text(text)
PYEOF
    systemctl restart mongod
  else
    log "MongoDB authorization already enabled in /etc/mongod.conf."
    if [[ -f "$MONGO_CREDS_FILE" ]]; then
      # shellcheck disable=SC1090
      source "$MONGO_CREDS_FILE"
    else
      MONGO_PASS="EXISTING_ADMIN_PASSWORD"
      warn "Authorization was already enabled; verify MONGO_URI in ${APP_DIR}/server/.env."
    fi
  fi

  MONGO_URI="mongodb://abstractsAdmin:${MONGO_PASS}@127.0.0.1:27017/abstracts?authSource=admin"

  # Daily 2:30 AM mongodump backup retaining 14 days
  mkdir -p /var/backups/abstracts
  chown -R "$APP_USER:$APP_USER" /var/backups/abstracts
  BACKUP_CRON="30 2 * * * mongodump --uri='${MONGO_URI}' --out=/var/backups/abstracts/\$(date +\\%F) && find /var/backups/abstracts -maxdepth 1 -mtime +14 -exec rm -rf {} +"
  if ! crontab -u "$APP_USER" -l 2>/dev/null | grep -q '/var/backups/abstracts'; then
    { crontab -u "$APP_USER" -l 2>/dev/null || true; printf '%s\n' "$BACKUP_CRON"; } | crontab -u "$APP_USER" -
  fi
else
  log "Step 2/7: Using external MongoDB Atlas URI."
  MONGO_URI="$ATLAS_MONGO_URI"
fi

# ── Step 2.5: Local Redis (127.0.0.1 only) ─────────────────────────────────────
REDIS_URL_ENV=""
if [[ "$ENABLE_REDIS" -eq 1 ]]; then
  log "Installing local Redis bound to 127.0.0.1..."
  if ! command -v redis-server >/dev/null 2>&1; then
    apt-get update -y
    apt-get install -y redis-server
  fi

  if [[ -f /etc/redis/redis.conf ]]; then
    python3 - <<'PYEOF'
from pathlib import Path
import re

conf_path = Path('/etc/redis/redis.conf')
text = conf_path.read_text()
if re.search(r'^\s*bind\s+', text, re.M):
    text = re.sub(r'^\s*bind\s+.*$', 'bind 127.0.0.1 -::1', text, flags=re.M)
else:
    text += '\nbind 127.0.0.1 -::1\n'
if re.search(r'^\s*protected-mode\s+', text, re.M):
    text = re.sub(r'^\s*protected-mode\s+.*$', 'protected-mode yes', text, flags=re.M)
else:
    text += 'protected-mode yes\n'
conf_path.write_text(text)
PYEOF
  fi

  systemctl enable --now redis-server
  redis-cli ping | grep -q PONG || err "Redis failed local ping check."
  REDIS_URL_ENV="redis://127.0.0.1:6379"
fi

# ── Step 3: Clone / Update Repository & Environment Files ──────────────────────
log "Step 3/7: Cloning/updating repository and creating production .env files..."
if [[ ! -d "${APP_DIR}/.git" ]]; then
  run_as_app "git clone --branch '${BRANCH}' '${REPO_URL}' '${APP_DIR}'"
else
  run_as_app "cd '${APP_DIR}' && git fetch origin '${BRANCH}' && git reset --hard 'origin/${BRANCH}'"
fi

if [[ ! -f "${APP_DIR}/.env.production" ]]; then
  cat > "${APP_DIR}/.env.production" <<EOF
# Frontend build-time environment (Vite reads from project root, NOT src/.env)
# Leave VITE_API_URL empty for same-origin /api behind Nginx, or set ${FRONTEND_ORIGIN}
VITE_API_URL=${FRONTEND_ORIGIN}
VITE_FIREBASE_API_KEY=
VITE_FIREBASE_AUTH_DOMAIN=
VITE_FIREBASE_PROJECT_ID=
VITE_FIREBASE_STORAGE_BUCKET=
VITE_FIREBASE_MESSAGING_SENDER_ID=
VITE_FIREBASE_APP_ID=
EOF
  chown "$APP_USER:$APP_USER" "${APP_DIR}/.env.production"
  chmod 600 "${APP_DIR}/.env.production"
fi

if [[ ! -f "${APP_DIR}/server/.env" ]]; then
  JWT_SECRET=$(openssl rand -hex 64)
  ADMIN_SECRET_KEY=$(openssl rand -hex 32)
  cat > "${APP_DIR}/server/.env" <<EOF
NODE_ENV=production
PORT=3001
FRONTEND_URL=${FRONTEND_ORIGIN}

MONGO_URI=${MONGO_URI}
REDIS_URL=${REDIS_URL_ENV}

JWT_SECRET=${JWT_SECRET}
ADMIN_SECRET_KEY=${ADMIN_SECRET_KEY}

# External AI & Search APIs (fill in and run: pm2 reload abstracts-api --update-env)
GROQ_API_KEY=
GEMINI_API_KEY=
SEMANTIC_SCHOLAR_API_KEY=

# Firebase Admin SDK + Web API Key
FIREBASE_PROJECT_ID=
FIREBASE_CLIENT_EMAIL=
FIREBASE_PRIVATE_KEY=
FIREBASE_API_KEY=

# SMTP Email Settings
SMTP_HOST=
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=
SMTP_PASS=
EMAIL_FROM="Abstracts ResearchHub <no-reply@${DOMAIN}>"
EOF
  chown "$APP_USER:$APP_USER" "${APP_DIR}/server/.env"
  chmod 600 "${APP_DIR}/server/.env"
fi

# ── Step 4: Build Frontend & Start Backend via PM2 (fork mode) ─────────────────
log "Step 4/7: Building frontend and starting backend with PM2..."
run_as_app "cd '${APP_DIR}' && npm ci && npm run build"
run_as_app "cd '${APP_DIR}/server' && npm ci --omit=dev"

if run_as_app "pm2 describe abstracts-api >/dev/null 2>&1"; then
  run_as_app "cd '${APP_DIR}/server' && pm2 reload abstracts-api --update-env"
else
  if [[ "$ENABLE_REDIS" -eq 1 ]]; then
    run_as_app "cd '${APP_DIR}/server' && pm2 start index.js --name abstracts-api -i max"
  else
    run_as_app "cd '${APP_DIR}/server' && pm2 start index.js --name abstracts-api"
  fi
fi
run_as_app "pm2 save"

# Enable PM2 auto-start on server reboot
NODE_BIN_DIR=$(dirname "$(command -v node)")
env PATH="${PATH}:${NODE_BIN_DIR}" pm2 startup systemd -u "$APP_USER" --hp "/home/${APP_USER}" >/dev/null || true

# ── Step 5: Configure Nginx Reverse Proxy & HTTPS ──────────────────────────────
log "Step 5/7: Configuring Nginx for ${DOMAIN}..."
NGINX_SITE="/etc/nginx/sites-available/abstracts"

if [[ "$SSL_MODE" == "custom" ]]; then
  cat > "$NGINX_SITE" <<EOF
server {
    listen 80;
    server_name ${DOMAIN};
    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl http2;
    server_name ${DOMAIN};

    ssl_certificate     ${SSL_CERT};
    ssl_certificate_key ${SSL_KEY};
    ssl_protocols       TLSv1.2 TLSv1.3;

    root ${APP_DIR}/dist;
    index index.html;
    client_max_body_size 10M;

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml application/xml+rss text/javascript image/svg+xml;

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
EOF
else
  cat > "$NGINX_SITE" <<EOF
server {
    listen 80;
    server_name ${DOMAIN};

    root ${APP_DIR}/dist;
    index index.html;
    client_max_body_size 10M;

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml application/xml+rss text/javascript image/svg+xml;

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
EOF
fi

ln -sf "$NGINX_SITE" /etc/nginx/sites-enabled/abstracts
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable --now nginx
systemctl reload nginx

if [[ "$SSL_MODE" == "certbot" ]]; then
  log "Requesting Let's Encrypt HTTPS certificate via Certbot..."
  if [[ -n "$CERTBOT_EMAIL" ]]; then
    certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$CERTBOT_EMAIL" --redirect || \
      warn "Certbot failed (ensure DNS for ${DOMAIN} points to this server and port 80 is reachable). Re-run: sudo certbot --nginx -d ${DOMAIN}"
  else
    warn "No --email supplied; run interactively to issue HTTPS cert: sudo certbot --nginx -d ${DOMAIN}"
  fi
fi

# ── Step 6: Install Auto-Deploy Script (/usr/local/bin/deploy-abstracts.sh) ────
log "Step 6/7: Installing /usr/local/bin/deploy-abstracts.sh..."
cat > /usr/local/bin/deploy-abstracts.sh <<EOF
#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR}"
BRANCH="${BRANCH}"
LOCK_FILE="/tmp/abstracts-deploy.lock"

exec 9>"\$LOCK_FILE"
if ! flock -n 9; then
  echo "Another deployment is already running. Exiting."
  exit 0
fi

cd "\$APP_DIR"
PREV_COMMIT=\$(git rev-parse HEAD)
ROLLED_BACK=0

rollback() {
  if [ "\$ROLLED_BACK" -eq 1 ]; then return; fi
  ROLLED_BACK=1
  echo "❌ Deployment failed! Rolling back to \$PREV_COMMIT..."
  cd "\$APP_DIR"
  git reset --hard "\$PREV_COMMIT"
  npm ci && npm run build
  cd "\$APP_DIR/server" && npm ci --omit=dev
  pm2 reload abstracts-api --update-env || pm2 start index.js --name abstracts-api
  exit 1
}

trap rollback ERR

git fetch origin "\$BRANCH"
NEW_COMMIT=\$(git rev-parse "origin/\$BRANCH")

if [ "\$PREV_COMMIT" = "\$NEW_COMMIT" ]; then
  echo "Already up to date (\$PREV_COMMIT)."
  exit 0
fi

echo "=== Deploying \$NEW_COMMIT at \$(date -Iseconds) (prev: \$PREV_COMMIT) ==="
git reset --hard "origin/\$BRANCH"

npm ci
npm run build

cd "\$APP_DIR/server"
npm ci --omit=dev

if pm2 describe abstracts-api >/dev/null 2>&1; then
  pm2 reload abstracts-api --update-env
else
  pm2 start index.js --name abstracts-api
fi
pm2 save

sleep 5
curl -fsS http://127.0.0.1:3001/api/health >/dev/null
pm2 jlist | grep -q '"status":"online"'

trap - ERR
echo "✅ Deployed \$NEW_COMMIT successfully!"
EOF
chmod 755 /usr/local/bin/deploy-abstracts.sh

if [[ "$AUTO_DEPLOY" == "cron" ]]; then
  touch /var/log/abstracts-autodeploy.log
  chown "$APP_USER:$APP_USER" /var/log/abstracts-autodeploy.log
  DEPLOY_CRON="*/2 * * * * /usr/local/bin/deploy-abstracts.sh >> /var/log/abstracts-autodeploy.log 2>&1"
  if ! crontab -u "$APP_USER" -l 2>/dev/null | grep -q '/usr/local/bin/deploy-abstracts.sh'; then
    { crontab -u "$APP_USER" -l 2>/dev/null || true; printf '%s\n' "$DEPLOY_CRON"; } | crontab -u "$APP_USER" -
  fi
fi

# ── Step 7: Post-Install Verification ──────────────────────────────────────────
log "Step 7/7: Verifying backend health, Nginx proxy, and outbound APIs..."
sleep 4
curl -fsS http://127.0.0.1:3001/api/health && echo ""
curl -fsS -H "Host: ${DOMAIN}" http://127.0.0.1/api/health && echo ""
run_as_app "pm2 status"

for url in "https://api.groq.com" "https://api.openalex.org/works" "https://api.semanticscholar.org"; do
  code=$(curl -sIo /dev/null -w '%{http_code}' --max-time 5 "$url" || echo "000")
  echo "Outbound check $url -> HTTP $code"
done

cat <<EOF

====================================================================
✅ University server setup complete!
====================================================================
App directory : ${APP_DIR}
Deploy user   : ${APP_USER}
Domain        : ${FRONTEND_ORIGIN}
MongoDB mode  : ${DB_MODE}
Auto-deploy   : ${AUTO_DEPLOY} (/usr/local/bin/deploy-abstracts.sh)

NEXT REQUIRED STEPS:
1. Add your API & Firebase keys:
   - ${APP_DIR}/.env.production  (VITE_FIREBASE_* keys, then run:
     sudo su - ${APP_USER} -c "cd ${APP_DIR} && npm run build")
   - ${APP_DIR}/server/.env       (GROQ_API_KEY, GEMINI_API_KEY,
     SEMANTIC_SCHOLAR_API_KEY, FIREBASE_*, SMTP_*, then run:
     sudo su - ${APP_USER} -c "pm2 reload abstracts-api --update-env")
2. In Firebase Console -> Authentication -> Settings -> Authorized domains:
   add "${DOMAIN}".
3. Check logs anytime:
   sudo su - ${APP_USER} -c "pm2 logs abstracts-api --lines 50"
4. Start/verify all services anytime using:
   sudo bash ${APP_DIR}/startup.sh
====================================================================
EOF
