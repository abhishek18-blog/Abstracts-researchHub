# Abstracts: Research Hub — University Bare-Metal Server Deployment & Auto-Deploy Guidelines

This guide explains the full architecture of **Abstracts: Research Hub**, everything required to host it on a **bare-metal university Linux server** (replacing Vercel + Render), and how to wire **automatic deployments from GitHub** so any push to `main` automatically updates the live university server.

---

## 1. Complete Project Understanding

### 1.1 Tech Stack & Architecture
- **Frontend (`src/`):** React 18, TypeScript, Vite 6, Tailwind CSS v4, Lucide icons, Motion, Recharts.
  - **Entry & State:** `src/main.tsx` → `src/app/App.tsx` (Landing page, About page, Auth screen, Guest mode, Library, Projects, For You, Discover, Community, Settings, AI Chat sidebar).
  - **API Client:** `src/app/services/api.ts` (uses `fetch` with `credentials: 'include'` + `Authorization: Bearer <token>` fallback).
  - **Firebase Client SDK:** `src/app/services/firebase.ts` (Firebase Auth for Google Sign-In / Password Reset, plus Firebase Analytics segmented by logged-in UID vs. guest).
  - **End-to-End Encryption (E2EE):** `src/app/services/encryptionService.ts` (client-side **AES-256-GCM** encryption/decryption for Community messages using the browser **Web Crypto API** `crypto.subtle` and HKDF-SHA256 room keys).
  - **Action Debounce/Locking:** `src/app/hooks/useActionLock.ts` (prevents duplicate requests on rapid button clicks).
- **Backend (`server/`):** Node.js (ES Modules), Express 4, Mongoose 9 (MongoDB).
  - **Entry Point:** `server/index.js` (listens on `0.0.0.0:${PORT}`, default `3001`).
  - **Database:** `server/database.js` + 12 Mongoose models in `server/models/index.js`:
    - `User`, `Paper`, `Project`, `SavedPaper`, `ReadingProgress`, `Conversation`, `Message`, `Community`, `CommunityMember`, `JoinRequest`, `CommunityPost`, `AbstractHighlight`.
  - **Routes (`/api/*`):**
    - `/api/auth` (public): register, login, logout, Google OAuth (`google` & mobile `google-mobile`), forgot-password, `make-admin`, `me`.
    - `/api/papers`: CRUD, save/unsave bookmark, reading progress, abstract highlights.
    - `/api/projects`: project CRUD, add/remove papers.
    - `/api/search`: 3-tier academic paper search (OpenAlex / Semantic Scholar authenticated / Semantic Scholar unauthenticated fallback) + paper import.
    - `/api/ai`: AI paper suggestions (`suggestPapers`; PDF summarization is intentionally commented out).
    - `/api/chat`: AI research chat assistant (Groq primary models `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b` with Gemini fallback).
    - `/api/community`: communities, membership, private join requests, XSS-sanitized posts, admin cover photo & metadata updates.
    - `/api/user`: profile, password, account deletion, raster-only avatar upload (in-memory `multer`, max 5 MB; no local disk uploads folder required).
    - `/api/stats`: dashboard statistics.
    - `/` & `/api/health`: health check endpoints returning JSON `{ success: true, ... }`.
- **Security Mechanisms Built Into the Backend:**
  - `helmet` HTTP security headers (`crossOriginResourcePolicy: "cross-origin"`).
  - Strict `cors` + `csrfProtection` middleware (`ALLOWED_ORIGINS` in `server/middleware/index.js`).
  - `HttpOnly` JWT cookies (`token`, 7-day expiry) + `Bearer` token support.
  - Per-IP rate limiting via `express-rate-limit`:
    - Global: 200 req / 15 min
    - Search (`/api/search`): 30 req / min
    - AI (`/api/ai`): 10 req / min
    - Auth (`/register`, `/login`, `/google`, `/forgot-password`): 5 req / 15 min
    - Community posts (`POST /api/community/:id/posts`): 5 req / min
  - Account lockout after 10 failed logins (30 min), `xss` sanitization on community posts, SSRF/ReDoS guards in `searchController.js`, and strict image MIME filtering (blocking SVG uploads).

---

## 2. What Vercel & Render Provided (and What You Must Replace on Bare Metal)

| Platform Feature | Previously Handled By | How You Replicate It on Bare Metal |
| :--- | :--- | :--- |
| **Static asset hosting (`dist/`)** | Vercel CDN | **Nginx** serving `/var/www/abstracts/dist` |
| **SPA client-side routing** (`vercel.json`) | Vercel `rewrites: /(.*) -> /index.html` | Nginx `try_files $uri $uri/ /index.html;` |
| **Backend process hosting** | Render Web Service (`node index.js`) | **PM2** (or `systemd`) keeping `server/index.js` running across crashes/reboots |
| **Reverse proxy & port mapping** | Render / Vercel edge proxy | **Nginx** proxying `/api/` → `http://127.0.0.1:3001` |
| **SSL / HTTPS termination** | Vercel & Render Auto-TLS | **Certbot (Let's Encrypt)**, Caddy, or your **University IT SSL certificate** |
| **Environment secrets** | Vercel & Render dashboards | `.env.production` (root, build-time) + `server/.env` (backend runtime) |
| **Logs & rotation** | Render log stream | `pm2 logs` + `pm2-logrotate` (or `journalctl`) |
| **Git-push auto-deploy** | Vercel & Render Git integrations | **GitHub Actions Self-Hosted Runner** (recommended behind university firewalls), SSH deploy, or `git` polling timer |
| **Database** | MongoDB Atlas (external) | Local **MongoDB** on the university server (with `mongodump` cron backups) or Atlas |

### Critical Repo-Specific Gotchas on Bare Metal

1. **`VITE_API_URL` & `.env.production` (`src/app/services/api.ts`):**
   `src/app/services/api.ts` uses `import.meta.env.VITE_API_URL ?? (import.meta.env.PROD ? 'https://abstracts-researchhub.onrender.com' : '')`.
   - **Fix:** Create `/var/www/abstracts/.env.production` at the **project root** (Vite ignores `src/.env`) and set `VITE_API_URL=https://your-university-domain` or empty `VITE_API_URL=` (so Nginx serves both frontend and `/api` on the same domain).
   - **Security:** Put **only** `VITE_API_URL` and the 6 public `VITE_FIREBASE_*` keys in `.env.production` — **never** put `GROQ_API_KEY` or other backend secrets there (Vite compiles all `VITE_*` variables into public client JS).
2. **`FRONTEND_URL` is mandatory for CORS and CSRF (`server/middleware/index.js`):**
   `ALLOWED_ORIGINS` only permits `localhost` dev ports, the old Vercel/Render URLs, and `process.env.FRONTEND_URL` (supports comma-separated origins). If `FRONTEND_URL` is missing or has the wrong domain/protocol, every `POST`/`PUT`/`DELETE` request fails with `403`.
3. **HTTPS is mandatory in production (for TWO reasons):**
   - `server/controllers/authController.js` sets `secure: true` and `sameSite: 'none'` on the `HttpOnly` auth cookie whenever `NODE_ENV=production`. Browsers refuse `secure` cookies over plain `http://`.
   - `src/app/services/encryptionService.ts` uses `crypto.subtle` (Web Crypto API), which browsers disable on non-HTTPS origins (except `localhost`). Without HTTPS, Community E2EE throws `"Web Crypto API is unavailable. Use HTTPS or localhost."`
4. **`trust proxy` setting (`server/index.js`):**
   `app.set('trust proxy', 1)` expects **one** reverse proxy (Nginx) passing `X-Forwarded-For` and `X-Forwarded-Proto`. Make sure Nginx sets those headers; if your university network already sits behind an institutional load balancer/reverse proxy *in addition* to Nginx, update `trust proxy` to `2` (or configure Nginx `set_real_ip_from`).
5. **Firebase Authorized Domains:**
   Add your university domain (e.g., `abstracts.cs.university.edu`) in **Firebase Console → Authentication → Settings → Authorized domains**, or Google sign-in will be blocked.
6. **University Firewall (Inbound & Outbound):**
   - **Inbound:** Only ports `80` and `443` (and `22` for admin SSH) should be exposed. Keep `3001` (Node), `6379` (Redis), and `27017` (MongoDB) bound to `127.0.0.1`.
   - **Outbound:** The server must be allowed outbound HTTPS (`443`) to Groq (`api.groq.com`), Gemini (`generativelanguage.googleapis.com`), Semantic Scholar (`api.semanticscholar.org`), OpenAlex (`api.openalex.org`), Firebase/Google APIs, and outbound SMTP (`587`/`465`) if email notifications are used.
   - **No public ports 80/443 available?** Use a free (**\$0**) **Named Cloudflare Tunnel** (`cloudflared service install <TOKEN>`) routing your domain to `http://127.0.0.1:80`, and set `app.set('trust proxy', 2)` in `server/index.js`.

---

## 3. Initial Bare-Metal University Server Setup (Ubuntu/Debian)

> **Quick Automated Install:** Instead of running all steps manually, you can run:
> ```bash
> sudo bash setup-university-server.sh --domain abstracts.your-university.edu --email admin@your-university.edu --branch bare-metal-server
> ```
> Then fill in your API/Firebase/SMTP keys in `/var/www/abstracts/.env.production` and `/var/www/abstracts/server/.env`, and start/verify anytime with `sudo bash /var/www/abstracts/startup.sh --build --restart`.

Run these steps once on the university server.

### Step 1: System Updates, Firewall, and Core Packages
```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl git nginx ufw certbot python3-certbot-nginx build-essential

# Install Node.js 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v && npm -v

# Install PM2 globally + log rotation
sudo npm install -g pm2
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 20M
pm2 set pm2-logrotate:retain 14

# Configure firewall
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx Full'   # ports 80 & 443
sudo ufw enable
sudo ufw status
```

### Step 2: Database Setup (Choose Local MongoDB OR MongoDB Atlas)

#### Option 2A: Self-Hosted MongoDB on the Bare-Metal Server
```bash
# Install MongoDB 8.0 (Ubuntu 22.04/24.04 — check official MongoDB repo for your exact Ubuntu codename)
curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc | \
  sudo gpg -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor

echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu $(lsb_release -cs)/mongodb-org/8.0 multiverse" | \
  sudo tee /etc/apt/sources.list.d/mongodb-org-8.0.list

sudo apt update && sudo apt install -y mongodb-org
sudo systemctl enable --now mongod
```
Create an authenticated MongoDB user and enable auth:
```bash
mongosh --eval '
  use admin;
  db.createUser({
    user: "abstractsAdmin",
    pwd: "CHANGE_THIS_STRONG_PASSWORD",
    roles: [{ role: "readWrite", db: "abstracts" }, { role: "dbAdmin", db: "abstracts" }]
  });
'
```
Edit `/etc/mongod.conf` to ensure:
```yaml
net:
  port: 27017
  bindIp: 127.0.0.1
security:
  authorization: enabled
```
Restart MongoDB and schedule daily backups:
```bash
sudo systemctl restart mongod
sudo mkdir -p /var/backups/abstracts

# Daily 2:30 AM MongoDB backup, keeping last 14 days
(crontab -l 2>/dev/null; echo "30 2 * * * mongodump --uri='mongodb://abstractsAdmin:CHANGE_THIS_STRONG_PASSWORD@127.0.0.1:27017/abstracts?authSource=admin' --out=/var/backups/abstracts/\$(date +\%F) && find /var/backups/abstracts -maxdepth 1 -mtime +14 -exec rm -rf {} +") | crontab -
```

#### Option 2B: Keep MongoDB Atlas
If your university server has outbound internet access on `27017` (and SRV DNS), you can skip installing MongoDB locally and simply put your `mongodb+srv://...` connection string in `MONGO_URI` (whitelist your university server's public IP in Atlas Network Access).

#### Redis (Recommended for Multi-Core PM2 Cluster Mode)
```bash
sudo apt-get update && sudo apt-get install -y redis-server
sudo systemctl enable --now redis-server
redis-cli ping   # Expected: PONG
```
Confirm `/etc/redis/redis.conf` has `bind 127.0.0.1 -::1` and `protected-mode yes`. With `REDIS_URL=redis://127.0.0.1:6379` set in `server/.env`, rate limits, the 1-hour search cache, and real-time community updates share state across all PM2 cluster workers.

### Step 3: Clone Repo & Create Environment Files
Create a dedicated directory (do **not** run production as root):
```bash
sudo mkdir -p /var/www/abstracts
sudo chown -R $USER:$USER /var/www/abstracts
git clone https://github.com/abhishek18-blog/Abstracts-researchHub.git /var/www/abstracts
```

1. **Frontend build environment file (`/var/www/abstracts/.env.production` — public Vite values ONLY, never `GROQ_API_KEY`):**
   ```env
   VITE_API_URL=https://abstracts.your-university.edu
   VITE_FIREBASE_API_KEY=your_firebase_web_api_key
   VITE_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
   VITE_FIREBASE_PROJECT_ID=your-project-id
   VITE_FIREBASE_STORAGE_BUCKET=your-project.firebasestorage.app
   VITE_FIREBASE_MESSAGING_SENDER_ID=your_sender_id
   VITE_FIREBASE_APP_ID=your_app_id
   ```
   *(After editing `.env.production`, always rebuild the frontend: `npm run build`.)*

2. **Backend runtime environment file (`/var/www/abstracts/server/.env` — all private secrets):**
   ```env
   NODE_ENV=production
   PORT=3001
   FRONTEND_URL=https://abstracts.your-university.edu

   # Database (local authenticated MongoDB or Atlas URI)
   MONGO_URI=mongodb://abstractsAdmin:CHANGE_THIS_STRONG_PASSWORD@127.0.0.1:27017/abstracts?authSource=admin

   # Local Redis (optional; enables PM2 cluster mode -i max)
   REDIS_URL=redis://127.0.0.1:6379

   # Security Secrets (generate JWT_SECRET via: openssl rand -hex 64)
   JWT_SECRET=replace_with_64_byte_random_hex
   ADMIN_SECRET_KEY=replace_with_strong_admin_key

   # AI & External Academic Search APIs
   GROQ_API_KEY=gsk_...
   GEMINI_API_KEY=AIza...
   SEMANTIC_SCHOLAR_API_KEY=your_s2_api_key

   # Firebase Admin (Service Account) + Web API Key for forgot-password flow
   FIREBASE_PROJECT_ID=your-project-id
   FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxxx@your-project.iam.gserviceaccount.com
   FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nYOUR_KEY_LINES\n-----END PRIVATE KEY-----\n"
   FIREBASE_API_KEY=your_firebase_web_api_key

   # Production Email (SMTP) — omit only if testing without real emails
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=your_smtp_user
   SMTP_PASS=your_smtp_app_password
   EMAIL_FROM="Abstracts ResearchHub <no-reply@your-university.edu>"
   ```
   Lock down permissions so other users on the shared server cannot read secrets (and reload PM2 after backend `.env` edits):
   ```bash
   chmod 600 /var/www/abstracts/.env.production /var/www/abstracts/server/.env
   ```

### Where Production Data, Secrets & Backups Are Saved
- **Live MongoDB data:** `/var/lib/mongodb` (local MongoDB) or your MongoDB Atlas cluster.
- **Automated DB backups:** `/var/backups/abstracts/YYYY-MM-DD` (daily 2:30 AM `mongodump`, 14-day retention — periodically `rsync`/`scp` off-server for hardware failure protection).
- **Redis cache/rate-limit state:** `/var/lib/redis` (`127.0.0.1:6379`).
- **App code, `dist/` & secrets:** `/var/www/abstracts`, `/var/www/abstracts/.env.production`, `/var/www/abstracts/server/.env` (`chmod 600`).
- **PM2 state & rotated logs:** `/home/abstracts/.pm2` (`pm2-logrotate`: 20 MB max, 14 files).

### Step 4: Build Frontend & Start Backend with PM2
```bash
cd /var/www/abstracts
npm ci
npm run build

cd /var/www/abstracts/server
npm ci --omit=dev
pm2 start index.js --name abstracts-api
pm2 save
pm2 startup
# Copy and run the sudo command printed by `pm2 startup` so PM2 auto-starts after server reboot
```

### Step 5: Configure Nginx Reverse Proxy & HTTPS
Create `/etc/nginx/sites-available/abstracts`:
```nginx
server {
    listen 80;
    server_name abstracts.your-university.edu;

    root /var/www/abstracts/dist;
    index index.html;

    # Allow up to 10MB bodies (matches Express json/urlencoded limit & 5MB avatar uploads)
    client_max_body_size 10M;

    # Gzip compression for faster static delivery
    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml application/xml+rss text/javascript image/svg+xml;

    # Backend API proxy -> Express on 127.0.0.1:3001
    location /api/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }

    # Cache hashed Vite build assets aggressively
    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
        try_files $uri =404;
    }

    # SPA fallback (replaces vercel.json rewrite)
    location / {
        try_files $uri $uri/ /index.html;
    }
}
```
Activate the config and enable HTTPS:
```bash
sudo ln -s /etc/nginx/sites-available/abstracts /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx

# Public domain: issue free Let's Encrypt cert & auto-redirect HTTP -> HTTPS
sudo certbot --nginx -d abstracts.your-university.edu
```
> **If the server is campus-only / behind university VPN (not reachable on public port 80):** Certbot HTTP-01 validation cannot reach your server. Ask your university IT team for an institutional TLS certificate (`.crt` + `.key`) or DNS-01 cert, and configure `listen 443 ssl;` + `ssl_certificate` / `ssl_certificate_key` in Nginx with a `301` redirect from port `80` to `https://`.

---

## 4. Automatic Updates When You Push to GitHub

To ensure **any commit pushed to `main` on GitHub automatically builds and deploys on your university server**, first create a safe deployment script on the server, then hook it up using **Option A (Recommended)**, **Option B**, or **Option C**.

### Step 1: Create `/var/www/abstracts/deploy.sh` on the Server
> Put this outside git tracking (e.g., `/usr/local/bin/deploy-abstracts.sh`) so `git reset` never overwrites it.

Create `/usr/local/bin/deploy-abstracts.sh`:
```bash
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
echo "=== Starting deploy at $(date -Iseconds) (current: $PREV_COMMIT) ==="

git fetch origin "$BRANCH"
NEW_COMMIT=$(git rev-parse "origin/$BRANCH")

if [ "$PREV_COMMIT" = "$NEW_COMMIT" ]; then
  echo "Already up to date ($PREV_COMMIT)."
  exit 0
fi

git reset --hard "origin/$BRANCH"

# Build frontend to a temp dir or verify build succeeds before swapping
npm ci
npm run build

# Install backend production dependencies
cd "$APP_DIR/server"
npm ci --omit=dev

# Reload PM2 zero-downtime (or start if not running)
if pm2 describe abstracts-api >/dev/null 2>&1; then
  pm2 reload abstracts-api --update-env
else
  pm2 start index.js --name abstracts-api
fi
pm2 save

# Smoke-test health endpoint
sleep 2
if ! curl -fsS http://127.0.0.1:3001/api/health >/dev/null; then
  echo "❌ Health check failed! Rolling back to $PREV_COMMIT..."
  cd "$APP_DIR"
  git reset --hard "$PREV_COMMIT"
  npm ci && npm run build
  cd "$APP_DIR/server" && npm ci --omit=dev
  pm2 reload abstracts-api --update-env
  exit 1
fi

echo "✅ Deployed $NEW_COMMIT successfully!"
```
Make it executable:
```bash
sudo chmod +x /usr/local/bin/deploy-abstracts.sh
```

---

### Option A (Recommended): GitHub Actions Self-Hosted Runner
**Why this is best for university servers:** University networks often block inbound SSH (`port 22`) from public cloud IPs (like GitHub-hosted runners). A **Self-Hosted Runner** runs *inside* your university server and makes **outbound** HTTPS (`443`) connections to GitHub—so it works behind NAT/firewalls with zero inbound ports opened for CI/CD.

1. **Register the runner on your university server:**
   In your GitHub repo (`abhishek18-blog/Abstracts-researchHub`), go to:
   **Settings → Actions → Runners → New self-hosted runner → Linux x64**.
   Run the exact commands GitHub displays (under your non-root deploy user, e.g., in `~/actions-runner`), then install it as a background service:
   ```bash
   cd ~/actions-runner
   sudo ./svc.sh install
   sudo ./svc.sh start
   sudo ./svc.sh status
   ```
   *(Security note: Because this is a public repository, keep the repo private OR restrict Actions settings to only run workflows from your own pushes/PRs, never untrusted forks.)*

2. **Add `.github/workflows/deploy.yml` to your repository:**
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
         - name: Deploy latest main on university bare-metal server
           run: /usr/local/bin/deploy-abstracts.sh
   ```
   Every push to `main` now triggers `/usr/local/bin/deploy-abstracts.sh` within seconds!

---

### Option B: GitHub Actions via SSH (If Port 22 Is Reachable Externally)
If your university IT allows inbound SSH from GitHub Actions:

1. Generate a dedicated deploy SSH key on your server:
   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/github_deploy -N ""
   cat ~/.ssh/github_deploy.pub >> ~/.ssh/authorized_keys
   chmod 600 ~/.ssh/authorized_keys
   ```
2. Add GitHub Secrets (**Settings → Secrets and variables → Actions**):
   - `SERVER_HOST`: your university server domain or IP
   - `SERVER_USER`: your Linux deploy username
   - `SERVER_SSH_KEY`: contents of `~/.ssh/github_deploy` (private key)
   - `SERVER_PORT`: `22` (or custom SSH port)
3. Add `.github/workflows/deploy-ssh.yml`:
   ```yaml
   name: Deploy via SSH

   on:
     push:
       branches: [main]
     workflow_dispatch:

   jobs:
     deploy:
       runs-on: ubuntu-latest
       steps:
         - name: Run deploy script over SSH
           uses: appleboy/ssh-action@v1.2.0
           with:
             host: ${{ secrets.SERVER_HOST }}
             username: ${{ secrets.SERVER_USER }}
             key: ${{ secrets.SERVER_SSH_KEY }}
             port: ${{ secrets.SERVER_PORT }}
             script: /usr/local/bin/deploy-abstracts.sh
   ```

---

### Option C: Zero-Agent Git Auto-Poll Timer (Simplest Fallback)
If you don't want a GitHub Runner daemon or open SSH ports, have `systemd` or `cron` poll GitHub every minute and only run `deploy-abstracts.sh` when `origin/main` has new commits:

```bash
# Run every 2 minutes, logging to /var/log/abstracts-autodeploy.log
(crontab -l 2>/dev/null; echo "*/2 * * * * /usr/local/bin/deploy-abstracts.sh >> /var/log/abstracts-autodeploy.log 2>&1") | crontab -
```
Make sure `/var/log/abstracts-autodeploy.log` is writable by your user (`sudo touch /var/log/abstracts-autodeploy.log && sudo chown $USER:$USER /var/log/abstracts-autodeploy.log`). Since `deploy-abstracts.sh` exits immediately when `PREV_COMMIT == NEW_COMMIT`, idle checks take <1 second, and any GitHub push goes live within 2 minutes.

---

## 5. Verification & Operations Checklist

### Post-Deployment Checks
1. **Health Endpoint:**
   ```bash
   curl -i https://abstracts.your-university.edu/api/health
   ```
   Expect HTTP `200` and `"success": true`.
2. **SPA Deep-Link Check:**
   Open `https://abstracts.your-university.edu/anything` in a browser and refresh — Nginx should serve `index.html` without a 404.
3. **Auth & Cookie Check:**
   Sign in with Email/Password and Google OAuth; verify in DevTools (`Application → Cookies`) that the `token` cookie is set (`HttpOnly`, `Secure`, `SameSite=None`) and `POST` actions (saving a paper, creating a project) do not hit `403 CSRF`.
4. **Community E2EE Check:**
   Open a Community channel over `https://` and post a message — confirm no `Web Crypto API is unavailable` error appears.
5. **Rate Limiter IP Check:**
   Ensure `pm2 logs abstracts-api` shows real client IPs (not `127.0.0.1`) so one user hitting a rate limit doesn't block the entire campus.

### Useful Maintenance Commands
```bash
sudo bash /var/www/abstracts/startup.sh --build --restart  # Start/rebuild/verify entire stack
pm2 status                          # Check Node API uptime/memory
pm2 logs abstracts-api --lines 100  # Tail backend logs
sudo nginx -t && sudo systemctl reload nginx
sudo certbot renew --dry-run        # Test SSL renewal

# Inspect local MongoDB collections & counts (note `paper` is singular)
mongosh "mongodb://abstractsAdmin:PASSWORD@127.0.0.1:27017/abstracts?authSource=admin" --quiet --eval "db.getCollectionNames().forEach(c => print(c + ':', db.getCollection(c).countDocuments()))"
```

### Quick Manual Rollback
```bash
cd /var/www/abstracts
git log --oneline -n 5
git reset --hard <good_commit_hash>
npm ci && npm run build
cd server && npm ci --omit=dev
pm2 reload abstracts-api --update-env
```
