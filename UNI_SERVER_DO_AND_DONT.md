# University Bare-Metal Server: Complete Hosting Runbook, Do's & Don'ts

This document combines the architecture of [deploy_guideliness.md](./deploy_guideliness.md) with everything verified in the actual **Abstracts: Research Hub** codebase—giving you **what NOT to do** and **exact step-by-step commands** to get it safely hosted on your university's bare-metal Ubuntu/Debian server.

---

## Part A: What NOT To Do (Critical Traps & Security Rules)

Read these before running any command:

1. **Do NOT deploy `POST /api/auth/google-mobile` as-is.**  
   `server/routes/auth.js` exposes `/google-mobile` without rate limiting, and `server/controllers/mobileAuthController.js` signs a valid JWT for **any** `email` sent in `req.body` with **zero token verification**. Fix or remove it before exposing the server.
2. **Do NOT leave `src/.env` as your frontend env file or put `GROQ_API_KEY` inside it.**  
   Vite ignores `src/.env` (it reads `.env` / `.env.production` from the **project root**). Because of `src/.env`, the current `dist/` bundle has all Firebase keys compiled as `undefined`. Also never prefix backend secrets (`GROQ_API_KEY`, `JWT_SECRET`, `ADMIN_SECRET_KEY`) with `VITE_`.
3. **Do NOT run `npm run build` without `VITE_API_URL` set (unless you edit `src/app/services/api.ts`).**  
   `src/app/services/api.ts` falls back to `https://abstracts-researchhub.onrender.com` in production builds when `VITE_API_URL` is empty.
4. **Do NOT deploy over plain `http://` (HTTPS is mandatory).**  
   - `server/controllers/authController.js` sets `secure: true` and `sameSite: 'none'` on the `token` cookie when `NODE_ENV=production` — browsers drop `Secure` cookies over `http://`.  
   - `src/app/services/encryptionService.ts` uses `crypto.subtle`, which throws `"Web Crypto API is unavailable. Use HTTPS or localhost."` over non-HTTPS origins.
5. **Do NOT copy your local `server/.env` to the server.**  
   Your local `server/.env` has `NODE_ENV=development` (which disables production error hiding and opens CORS to all origins) and lacks `FRONTEND_URL`. Always create a fresh `server/.env` on the server with `NODE_ENV=production` and `FRONTEND_URL=https://<your-domain>`.
6. **Do NOT expose ports `3001` (Node), `27017` (MongoDB), or `6379` (Redis) publicly.**  
   Only ports `80`, `443`, and `22` (SSH) should be reachable through `ufw`/campus firewall. Keep Node, MongoDB, and Redis bound to `127.0.0.1` behind Nginx.
7. **Do NOT run PM2 in multi-instance `cluster` mode unless Redis (`REDIS_URL`) is running.**  
   Without `REDIS_URL`, `searchController.js` (`searchCache`), `express-rate-limit`, and `communityEvents.js` fall back to per-process memory, so clustering splits them across workers. With Redis running and `REDIS_URL=redis://127.0.0.1:6379` set, all three sync via Redis (`rate-limit-redis`, Redis cache, and Redis Pub/Sub) and `pm2 start index.js -i max` is safe. Without Redis, stay in single-process `fork` mode (`pm2 start index.js --name abstracts-api`).
8. **Do NOT run PM2, `cron`, or a GitHub runner under different Linux users.**  
   PM2 stores its process list per user (`~/.pm2`). Use **one dedicated non-root user** (e.g., `abstracts`) for `/var/www/abstracts`, PM2, `cron`, and CI/CD.
9. **Do NOT attach a GitHub Self-Hosted Runner to a *public* repository with fork PR triggers.**  
   Fork PRs would run arbitrary commands inside your university server. Keep the repo private or only allow `push` on `main` (never `pull_request` / `pull_request_target`).
10. **Do NOT use `npx tsc --noEmit` as a blocking CI step yet.**  
    `tsconfig.json` currently fails `tsc --noEmit` with `TS6305` on `vite.config.d.ts`, while `npm run build` (`vite build`) works cleanly.
11. **Do NOT edit source files directly on the server or commit `.env*` files to Git.**  
    `git reset --hard` during deploys will overwrite manual server edits, and `.env*` files must stay server-local with `chmod 600`.
12. **Do NOT raise avatar (`5MB`) / community cover (`2MB`) limits while storing base64 in MongoDB.**  
    MongoDB has a hard 16 MB document limit; switch to disk/S3 storage if larger uploads are needed later.

---

## Part B: Step-by-Step Guide to Host on the University Bare-Metal Server

### Step 0: Fix Code Blockers Locally & Push to GitHub

Do these fixes on your development machine **before** cloning onto the university server:

1. **Disable or secure `POST /api/auth/google-mobile`** in `server/routes/auth.js` and `server/controllers/mobileAuthController.js`:
   - If you don't use the mobile app yet, comment out `router.post('/google-mobile', googleMobileLogin);` in `server/routes/auth.js`.
   - If you do use mobile, verify the Google/Firebase ID token with `admin.auth().verifyIdToken(token)` in `mobileAuthController.js` just like `googleLogin` in `server/controllers/authController.js`, and attach `authRateLimiter`.
2. **Make `src/app/services/api.ts` safe for same-origin bare-metal hosting:**
   - Change line 8 from:
     ```ts
     const VITE_API_URL = import.meta.env.VITE_API_URL || (import.meta.env.PROD ? 'https://abstracts-researchhub.onrender.com' : '');
     ```
     to:
     ```ts
     const VITE_API_URL = import.meta.env.VITE_API_URL || '';
     ```
     *(When Nginx serves both `dist/` and proxies `/api/`, an empty `VITE_API_URL` sends requests cleanly to `/api` on the same domain.)*
3. **Add `credentials: 'include'` to auth `fetch` calls in `src/app/components/AuthScreen.tsx`:**
   - On lines 38, 54, and 80 (`/auth/forgot-password`, `/auth/login` or `/auth/register`, `/auth/google`), add `credentials: 'include'` inside the `fetch` options object so `HttpOnly` cookies are always saved.
4. **Tune rate limits for campus NAT (if many students share one campus IP):**
   - Check `server/routes/auth.js` (currently `max: 5` per 15 min) and `server/index.js` (`globalLimiter` `max: 200` per 15 min). If students share a university Wi-Fi NAT IP, consider raising `authRateLimiter` (e.g., `20–30`) and `globalLimiter` (e.g., `1000`) while keeping account lockout (`10` attempts in `authController.js`).
5. **Remove `src/.env` from your local repo / move its `VITE_FIREBASE_*` values aside** (never commit them), then commit and push your fixes:
   ```bash
   git status
   git add server/routes/auth.js src/app/services/api.ts src/app/components/AuthScreen.tsx
   git commit -m "Prepare app for university bare-metal deployment"
   git push origin main
   ```

---

### Step 1: Initial Server Setup (Ubuntu/Debian Bare Metal)

SSH into your university server as a user with `sudo` privileges, then create a dedicated non-root deploy user (`abstracts`) and install core tools:

```bash
# 1. Update OS and install Nginx, Git, UFW, Certbot, and build tools
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl git nginx ufw certbot python3-certbot-nginx build-essential ca-certificates gnupg

# 2. Install Node.js 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v && npm -v

# 3. Install PM2 globally
sudo npm install -g pm2

# 4. Configure firewall (allow SSH + HTTP/HTTPS only)
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'
sudo ufw enable
sudo ufw status

# 5. Create a dedicated non-root deploy user (if you don't already have one)
sudo adduser --disabled-password --gecos "" abstracts
sudo mkdir -p /var/www/abstracts
sudo chown -R abstracts:abstracts /var/www/abstracts
```

Switch into the `abstracts` user for app setup (keep another terminal as your `sudo` user for `systemctl`/Nginx commands, or give `abstracts` temporary sudo if needed):
```bash
sudo su - abstracts
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 20M
pm2 set pm2-logrotate:retain 14
```

---

### Step 2: Database Setup (Choose Option A or Option B)

#### Option A: Local MongoDB on the University Server (Recommended for On-Prem)
Run as your `sudo` user (check your Ubuntu codename with `lsb_release -cs`, e.g., `jammy` for 22.04 or `noble` for 24.04):

```bash
# Install MongoDB 8.0
curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc | \
  sudo gpg -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor

echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu $(lsb_release -cs)/mongodb-org/8.0 multiverse" | \
  sudo tee /etc/apt/sources.list.d/mongodb-org-8.0.list

sudo apt update && sudo apt install -y mongodb-org
sudo systemctl enable --now mongod
```

Create the database admin user:
```bash
mongosh --eval '
  use admin;
  db.createUser({
    user: "abstractsAdmin",
    pwd: "REPLACE_WITH_STRONG_PASSWORD",
    roles: [{ role: "readWrite", db: "abstracts" }, { role: "dbAdmin", db: "abstracts" }]
  });
'
```

Verify `/etc/mongod.conf` binds only to localhost and enables authentication:
```yaml
net:
  port: 27017
  bindIp: 127.0.0.1
security:
  authorization: enabled
```
Restart MongoDB and set up daily automated backups:
```bash
sudo systemctl restart mongod
sudo mkdir -p /var/backups/abstracts
sudo chown -R abstracts:abstracts /var/backups/abstracts
```
As the `abstracts` user, add a daily 2:30 AM `mongodump` cron job (retaining 14 days):
```bash
(crontab -l 2>/dev/null; echo "30 2 * * * mongodump --uri='mongodb://abstractsAdmin:REPLACE_WITH_STRONG_PASSWORD@127.0.0.1:27017/abstracts?authSource=admin' --out=/var/backups/abstracts/\$(date +\%F) && find /var/backups/abstracts -maxdepth 1 -mtime +14 -exec rm -rf {} +") | crontab -
```

#### Option B: Keep MongoDB Atlas (External Cloud DB)
Skip installing `mongod`, verify the university server has outbound access to Atlas (`27017` + DNS SRV), and add your university server's public egress IP to **MongoDB Atlas → Network Access**.

---

### Step 2.5: Install Local Redis (Recommended for Multi-Core Scaling & Shared Rate Limits)

Binding Redis to `127.0.0.1` lets you run PM2 in multi-core cluster mode (`-i max`) with shared rate-limit counters, shared 1-hour search cache, and cross-worker real-time community updates (`Redis Pub/Sub`), without exposing port `6379` to the campus network.

Run as your `sudo` user (uses Ubuntu/Debian's built-in repository — no third-party GPG repo needed):
```bash
sudo apt-get update
sudo apt-get install -y redis-server
```

Confirm Redis is bound only to localhost in `/etc/redis/redis.conf`:
```conf
bind 127.0.0.1 -::1
protected-mode yes
```

Enable at boot, start, and verify:
```bash
sudo systemctl enable --now redis-server
redis-cli ping   # Expected output: PONG
ss -tlnp | grep 6379   # Should show 127.0.0.1:6379 (NOT 0.0.0.0:6379)
```

---

### Step 3: Clone the Repository & Create Production `.env` Files

> **If you ran `setup-university-server.sh`:** Both `.env.production` and `server/.env` are already created at `/var/www/abstracts/` with `chmod 600`, `MONGO_URI`, `REDIS_URL`, `JWT_SECRET`, and `ADMIN_SECRET_KEY` pre-generated. Simply edit them (`sudo -u abstracts nano /var/www/abstracts/.env.production` and `sudo -u abstracts nano /var/www/abstracts/server/.env`), fill in your Firebase/AI/SMTP keys, then run `sudo bash /var/www/abstracts/startup.sh --build --restart`.

If setting up manually, run as the `abstracts` user:
```bash
git clone https://github.com/abhishek18-blog/Abstracts-researchHub.git /var/www/abstracts
cd /var/www/abstracts
```

1. **Create `/var/www/abstracts/.env.production`** (public frontend build-time values ONLY — **never** put `GROQ_API_KEY` or backend secrets here, and note Vite ignores `src/.env`):
   ```bash
   cat > /var/www/abstracts/.env.production <<'EOF'
   VITE_API_URL=https://abstracts.your-university.edu
   VITE_FIREBASE_API_KEY=your_firebase_web_api_key
   VITE_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
   VITE_FIREBASE_PROJECT_ID=your-project-id
   VITE_FIREBASE_STORAGE_BUCKET=your-project.firebasestorage.app
   VITE_FIREBASE_MESSAGING_SENDER_ID=your_sender_id
   VITE_FIREBASE_APP_ID=1:your_sender_id:web:your_app_id
   EOF
   ```
   *(After any edit to `.env.production`, rebuild `dist/` with `npm run build`.)*

2. **Generate strong secrets** for the backend:
   ```bash
   openssl rand -hex 64   # Use output for JWT_SECRET
   openssl rand -hex 32   # Use output for ADMIN_SECRET_KEY
   ```

3. **Create `/var/www/abstracts/server/.env`** (all private backend secrets go here; after edits, run `pm2 reload abstracts-api --update-env`):
   ```bash
   cat > /var/www/abstracts/server/.env <<'EOF'
   NODE_ENV=production
   PORT=3001
   FRONTEND_URL=https://abstracts.your-university.edu

   # Database (Option A local MongoDB shown; replace with Atlas URI if using Option B)
   MONGO_URI=mongodb://abstractsAdmin:REPLACE_WITH_STRONG_PASSWORD@127.0.0.1:27017/abstracts?authSource=admin

   # Local Redis (enables shared rate limits, search cache, and PM2 cluster Pub/Sub)
   REDIS_URL=redis://127.0.0.1:6379

   # Security Secrets (paste outputs from openssl rand above)
   JWT_SECRET=PASTE_64_BYTE_HEX_HERE
   ADMIN_SECRET_KEY=PASTE_32_BYTE_HEX_HERE

   # AI & Academic Search APIs
   GROQ_API_KEY=gsk_...
   GEMINI_API_KEY=AIza...
   SEMANTIC_SCHOLAR_API_KEY=your_semantic_scholar_key

   # Firebase Admin SDK + Web API Key (for password-reset / legacy Firebase login fallback)
   FIREBASE_PROJECT_ID=your-project-id
   FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxxx@your-project.iam.gserviceaccount.com
   FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nYOUR_KEY_LINES\n-----END PRIVATE KEY-----\n"
   FIREBASE_API_KEY=your_firebase_web_api_key

   # Production Email (SMTP — e.g., Resend, Gmail, or your University SMTP relay)
   SMTP_HOST=smtp.resend.com
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=resend
   SMTP_PASS=re_...
   EMAIL_FROM="Abstracts ResearchHub <no-reply@your-university.edu>"
   EOF
   ```

4. **Lock down permissions** on both env files:
   ```bash
   chmod 600 /var/www/abstracts/.env.production /var/www/abstracts/server/.env
   ```

5. **Verify outbound network access from the university server** (watch for campus firewall blocks):
   ```bash
   curl -sI https://api.groq.com | head -n 1
   curl -sI https://api.openalex.org/works | head -n 1
   curl -sI https://api.semanticscholar.org | head -n 1
   ```

---

### Step 4: Build the Frontend & Start the Backend with PM2

Run as the `abstracts` user:
```bash
# 1. Build React frontend into /var/www/abstracts/dist
cd /var/www/abstracts
npm ci
npm run build

# Verify Firebase config & university API URL were baked into dist (not Render or undefined)
grep -o "your-project-id" dist/assets/*.js | head -n 1
grep -o "onrender.com" dist/assets/*.js || echo "OK: no Render URL in bundle"

# 2. Install backend production dependencies & start Node via PM2
#    Use `-i max` (cluster mode) when Redis is running & REDIS_URL is set;
#    use fork mode (omit `-i max`) if running without Redis.
cd /var/www/abstracts/server
npm ci --omit=dev
pm2 start index.js --name abstracts-api -i max
pm2 save
```

Configure PM2 to auto-start on server reboot (run `pm2 startup` as `abstracts`, then copy-paste and run the `sudo env ...` command it prints from your `sudo` terminal):
```bash
pm2 startup
```

Wait 5 seconds, then verify the backend connected to MongoDB and stayed online:
```bash
sleep 5
pm2 status
pm2 logs abstracts-api --lines 25 --nostream
curl -fsS http://127.0.0.1:3001/api/health
```
Confirm `restarts` is `0` and logs show `✅ MongoDB connected`, `✅ Redis connected`, and `✅ Community event bus subscribed to Redis Pub/Sub`.

---

### Step 5: Configure Nginx Reverse Proxy & HTTPS

Run these commands from your `sudo` terminal.

Create `/etc/nginx/sites-available/abstracts`:
```bash
sudo tee /etc/nginx/sites-available/abstracts >/dev/null <<'EOF'
server {
    listen 80;
    server_name abstracts.your-university.edu;

    root /var/www/abstracts/dist;
    index index.html;

    # Matches Express 10mb limit + Multer 5MB avatar uploads
    client_max_body_size 10M;

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml application/xml+rss text/javascript image/svg+xml;

    # Proxy API requests to Express on localhost:3001
    location /api/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }

    # Cache hashed Vite assets
    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
        try_files $uri =404;
    }

    # SPA fallback (replaces vercel.json)
    location / {
        try_files $uri $uri/ /index.html;
    }
}
EOF
```

Enable the site and reload Nginx:
```bash
sudo ln -sf /etc/nginx/sites-available/abstracts /etc/nginx/sites-enabled/abstracts
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

#### Enable HTTPS (Choose 5A or 5B)

* **Option 5A: Public University Domain (Let's Encrypt via Certbot):**
  ```bash
  sudo certbot --nginx -d abstracts.your-university.edu
  sudo certbot renew --dry-run
  ```
* **Option 5B: Internal / Campus-Only / VPN Server (University IT Certificate):**
  Place the IT-issued `.crt` (fullchain) and `.key` in `/etc/ssl/private/` (`chmod 600` on the key), then update `/etc/nginx/sites-available/abstracts` to redirect port `80` → `443` and serve SSL:
  ```nginx
  server {
      listen 80;
      server_name abstracts.your-university.edu;
      return 301 https://$host$request_uri;
  }

  server {
      listen 443 ssl http2;
      server_name abstracts.your-university.edu;

      ssl_certificate     /etc/ssl/certs/abstracts.uni.crt;
      ssl_certificate_key /etc/ssl/private/abstracts.uni.key;
      ssl_protocols       TLSv1.2 TLSv1.3;

      root /var/www/abstracts/dist;
      index index.html;
      client_max_body_size 10M;

      gzip on;
      gzip_types text/plain text/css application/json application/javascript text/xml application/xml application/xml+rss text/javascript image/svg+xml;

      location /api/ {
          proxy_pass http://127.0.0.1:3001;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
          proxy_set_header X-Real-IP $remote_addr;
          proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
          proxy_set_header X-Forwarded-Proto $scheme;
          proxy_read_timeout 120s;
      }

      location /assets/ {
          expires 1y;
          add_header Cache-Control "public, immutable";
          try_files $uri =404;
      }

      location / {
          try_files $uri $uri/ /index.html;
      }
  }
  ```
  Reload Nginx:
  ```bash
  sudo nginx -t && sudo systemctl reload nginx
  ```

> **Note on University Upstream Proxies / Cloudflare:** If your campus network puts a load balancer/reverse proxy—or a **Named Cloudflare Tunnel** (`$0` free tier, useful as a `systemd` service when campus IT blocks inbound ports `80`/`443`)—in front of Nginx, change `app.set('trust proxy', 1)` in `server/index.js` to `2` (or configure Nginx `set_real_ip_from`).

---

### Step 6: Configure Firebase Authorized Domains

1. Open **Firebase Console** → your project → **Authentication** → **Settings** → **Authorized domains**.
2. Click **Add domain** and add `abstracts.your-university.edu`.
3. Without this step, Google Sign-In (`signInWithPopup`) will fail.

---

### Step 7: Set Up Safe Auto-Deployment from GitHub

#### 7.1 Create the Deploy Script Outside Git (`/usr/local/bin/deploy-abstracts.sh`)
Unlike the basic script in `deploy_guideliness.md`, this version builds into a staging check and uses an `ERR` trap so a failed `npm run build` or failed MongoDB startup **automatically rolls back** to the previous working commit:

```bash
sudo tee /usr/local/bin/deploy-abstracts.sh >/dev/null <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/var/www/abstracts"
BRANCH="main"
LOCK_FILE="/tmp/abstracts-deploy.lock"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "Another deployment is already running. Exiting."
  exit 0
fi

cd "$APP_DIR"
PREV_COMMIT=$(git rev-parse HEAD)
ROLLED_BACK=0

rollback() {
  if [ "$ROLLED_BACK" -eq 1 ]; then return; fi
  ROLLED_BACK=1
  echo "❌ Deployment failed! Rolling back to $PREV_COMMIT..."
  cd "$APP_DIR"
  git reset --hard "$PREV_COMMIT"
  npm ci && npm run build
  cd "$APP_DIR/server" && npm ci --omit=dev
  pm2 reload abstracts-api --update-env || pm2 start index.js --name abstracts-api
  exit 1
}

trap rollback ERR

git fetch origin "$BRANCH"
NEW_COMMIT=$(git rev-parse "origin/$BRANCH")

if [ "$PREV_COMMIT" = "$NEW_COMMIT" ]; then
  echo "Already up to date ($PREV_COMMIT)."
  exit 0
fi

echo "=== Deploying $NEW_COMMIT at $(date -Iseconds) (prev: $PREV_COMMIT) ==="
git reset --hard "origin/$BRANCH"

# Build frontend
npm ci
npm run build

# Install backend production deps
cd "$APP_DIR/server"
npm ci --omit=dev

# Reload PM2 under the current (abstracts) user
if pm2 describe abstracts-api >/dev/null 2>&1; then
  pm2 reload abstracts-api --update-env
else
  pm2 start index.js --name abstracts-api
fi
pm2 save

# Wait for async initializeDatabase() in server/index.js and verify process stayed up
sleep 5
curl -fsS http://127.0.0.1:3001/api/health >/dev/null
pm2 jlist | grep -q '"status":"online"'

trap - ERR
echo "✅ Deployed $NEW_COMMIT successfully!"
EOF

sudo chmod 755 /usr/local/bin/deploy-abstracts.sh
```

#### 7.2 Hook Up Automatic Triggers (Choose Option A or Option B)

* **Option A (Recommended behind university firewalls — GitHub Self-Hosted Runner):**
  1. Ensure your GitHub repo is **private** (or restrict GitHub Actions to never run on fork PRs).
  2. In GitHub: **Settings → Actions → Runners → New self-hosted runner → Linux x64**.
  3. Install and run it **as the `abstracts` user** (NOT `root`), e.g. in `/home/abstracts/actions-runner`:
     ```bash
     sudo ./svc.sh install abstracts
     sudo ./svc.sh start
     sudo ./svc.sh status
     ```
  4. Commit `.github/workflows/deploy.yml` in your repo:
     ```yaml
     name: Deploy to University Server

     on:
       push:
         branches: [main]
       workflow_dispatch:

     jobs:
       deploy:
         runs-on: self-hosted
         steps:
           - name: Deploy latest main
             run: /usr/local/bin/deploy-abstracts.sh
     ```

* **Option B (Simplest zero-agent fallback — Cron Git Poll every 2 minutes):**
  Create the log file writable by `abstracts`:
  ```bash
  sudo touch /var/log/abstracts-autodeploy.log
  sudo chown abstracts:abstracts /var/log/abstracts-autodeploy.log
  ```
  As the `abstracts` user:
  ```bash
  (crontab -l 2>/dev/null; echo "*/2 * * * * /usr/local/bin/deploy-abstracts.sh >> /var/log/abstracts-autodeploy.log 2>&1") | crontab -
  ```

---

### Step 8: Post-Deployment Verification, Data Storage & Maintenance

#### Where Production Data & Files Are Saved
- **Live MongoDB data:** `/var/lib/mongodb` (local MongoDB) or your MongoDB Atlas cluster.
- **Automated DB backups:** `/var/backups/abstracts/YYYY-MM-DD` (daily 2:30 AM `mongodump`, 14-day retention — periodically `rsync`/`scp` off-server so a disk failure doesn't lose data).
- **Redis cache & rate-limit state:** `/var/lib/redis` (`127.0.0.1:6379`).
- **App code, `dist/` & secrets:** `/var/www/abstracts`, `/var/www/abstracts/.env.production`, `/var/www/abstracts/server/.env` (`chmod 600`).
- **PM2 state & rotated logs:** `/home/abstracts/.pm2` (`pm2-logrotate`: 20 MB max, 14 files).

#### Inspect Saved MongoDB Data
```bash
# All collection counts (note `paper` is singular)
mongosh "mongodb://abstractsAdmin:YOUR_PASSWORD@127.0.0.1:27017/abstracts?authSource=admin" --quiet --eval "db.getCollectionNames().forEach(c => print(c + ':', db.getCollection(c).countDocuments()))"

# Interactive shell
mongosh "mongodb://abstractsAdmin:YOUR_PASSWORD@127.0.0.1:27017/abstracts?authSource=admin"
```

#### One-Command Start / Restart
To start or verify the entire stack in one command anytime (MongoDB, Redis, frontend build if missing, PM2 `abstracts-api`, Nginx, and `cloudflared` if installed):
```bash
sudo bash /var/www/abstracts/startup.sh
# Optional flags:
# sudo bash /var/www/abstracts/startup.sh --build --restart
# Local PC test mode (leaves server/.env Atlas URI & /etc/nginx untouched):
# bash startup.sh --local --build --restart
```

Run these checks right after going live:

```bash
# 1. Public HTTPS API health check
curl -i https://abstracts.your-university.edu/api/health

# 2. Verify PM2 status and logs (check for real client IPs, not 127.0.0.1)
sudo su - abstracts -c "pm2 status && pm2 logs abstracts-api --lines 30 --nostream"

# 3. Verify port exposure (only 22, 80, 443 should appear on 0.0.0.0; 3001/6379/27017 stay on 127.0.0.1)
sudo ss -tulpn | grep -E ':80|:443|:3001|:6379|:27017'
```

In your browser (`https://abstracts.your-university.edu`):
1. Open `/anything-random` and refresh → must load the app (no Nginx `404`).
2. Sign in with **Email/Password** and **Google OAuth** → in DevTools (`Application → Cookies`), verify `token` cookie has `HttpOnly` and `Secure`.
3. Save a paper / create a project → verify no `403 CSRF validation failed` or CORS error.
4. Open a **Community** and send a message → verify E2EE works with no `Web Crypto API is unavailable` error.
5. Test **AI Chat** and **Paper Search** → verify Groq/OpenAlex outbound calls succeed.

#### Quick Manual Rollback (If Needed)
Run as the `abstracts` user:
```bash
cd /var/www/abstracts
git log --oneline -n 5
git reset --hard <good_commit_hash>
npm ci && npm run build
cd server && npm ci --omit=dev
pm2 reload abstracts-api --update-env
```
