# Docker Self-Hosted Deployment Guide

**Platform:** Self-hosted (VPS, dedicated server, cloud VM)
**Best For:** Full control, privacy, cost optimization at scale
**Estimated Setup Time:** 30-60 minutes

## Prerequisites

- Linux server (Ubuntu 22.04+ recommended)
- Docker and Docker Compose installed
- Domain name (optional but recommended)
- SSH access to server

## Server Requirements

**Building the image needs several times what running it does**, and the guide
below builds on the server (step 4). Size for whichever you actually do.

| Resource | Running a pre-built image | Building on the server |
| -------- | ------------------------- | ---------------------- |
| RAM      | 1GB min, 2GB+ recommended | **6GB+**               |
| CPU      | 1 core, 2+ recommended    | 2+ cores               |
| Storage  | 10GB, 20GB+ recommended   | 20GB+                  |
| OS       | Ubuntu 20.04+             | Ubuntu 22.04+          |

The builder stage runs `next build` under
`NODE_OPTIONS=--max-old-space-size=${NODE_HEAP_MB}`, and `Dockerfile:96` defaults
`NODE_HEAP_MB` to **4096**. A 4GB heap cap alone exceeds a 2GB box before the OS
and the Docker daemon are counted, so `--build` on a server sized from the
left-hand column is killed by the OOM killer rather than failing cleanly — the
same opaque `exit 137` / SIGKILL that
[`.context/architecture/ci.md`](../../architecture/ci.md) describes for CI.

Three ways out, cheapest first:

1. **Build elsewhere, run here.** Build in CI or on a workstation, push to a
   registry, and have the server pull. The right answer for a small VPS, and it
   keeps the runtime box in the left-hand column.
2. **Lower the cap to fit the box.** `NODE_HEAP_MB` is a build arg wired through
   `docker-compose.prod.yml`, so no file edit is needed:

   ```bash
   NODE_HEAP_MB=1536 docker compose -f docker-compose.prod.yml up -d --build
   ```

   Keep it below physical RAM. A cap above available memory converts a clean V8
   heap error into an OS kill, which is strictly harder to diagnose. This only
   works while the build genuinely fits — a fork with a lot of added code will
   need more, not less.

3. **Give the build machine more RAM temporarily.** Most VPS providers let you
   resize for an hour; build, then scale back down.

## Deployment Steps

### 1. Server Setup

Connect to your server and install Docker:

```bash
# Update system
sudo apt update && sudo apt upgrade -y

# Install Docker
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER

# Install Docker Compose
sudo apt install docker-compose-plugin -y

# Verify installation
docker --version
docker compose version
```

### 2. Clone Repository

```bash
# Clone your repository
git clone https://github.com/your-org/sunrise.git
cd sunrise
```

### 3. Configure Environment

```bash
# Copy example environment file
cp .env.example .env

# Edit with your production values
nano .env
```

**Required environment variables:**

```bash
# Database (Docker internal network)
DATABASE_URL="postgresql://postgres:your-secure-password@db:5432/sunrise"

# Authentication
BETTER_AUTH_SECRET="<generate with: openssl rand -base64 32>"
BETTER_AUTH_URL="https://yourdomain.com"
NEXT_PUBLIC_APP_URL="https://yourdomain.com"

# Environment
NODE_ENV="production"

# Docker database settings
DB_USER="postgres"
DB_PASSWORD="your-secure-password"
DB_NAME="sunrise"
```

**Client-side variables must be set BEFORE the build.** `NEXT_PUBLIC_*` is inlined
by the compiler during `next build`, so setting one on an already-built image or
service does nothing — there is no runtime lookup to intercept. That covers
analytics, error reporting and the consent toggle:

```bash
NEXT_PUBLIC_ANALYTICS_PROVIDER      # ga4 | posthog | plausible | console
NEXT_PUBLIC_GA4_MEASUREMENT_ID
NEXT_PUBLIC_POSTHOG_KEY
NEXT_PUBLIC_POSTHOG_HOST
NEXT_PUBLIC_PLAUSIBLE_DOMAIN
NEXT_PUBLIC_PLAUSIBLE_HOST
NEXT_PUBLIC_SENTRY_DSN
NEXT_PUBLIC_COOKIE_CONSENT_ENABLED  # "false" disables the banner
```

Absence is silent: `detectProvider()` simply returns `null` in production and no
analytics is sent, with nothing logged above `debug`. If you set a key and see no
data, check it reached the build before checking the provider (#662).

For `docker compose -f docker-compose.prod.yml`, these are already forwarded as
build args and read from the same `.env` as everything else — set them there and
rebuild. For a bare `docker build`, pass each with `--build-arg`; the Dockerfile
declares an `ARG` for every one.

**Optional (for email):**

```bash
RESEND_API_KEY="re_..."
EMAIL_FROM="noreply@yourdomain.com"
```

### 4. Build and Start

```bash
# Build and start in detached mode
docker compose -f docker-compose.prod.yml up -d --build

# View logs
docker compose -f docker-compose.prod.yml logs -f web
```

> **If this step dies without an error message** — the container vanishes, or you
> see `exit 137` / `Killed` — it is the OOM killer during `next build`, not a
> code fault. See [Server Requirements](#server-requirements): building needs
> ~6GB, and the `NODE_HEAP_MB` build arg is the lever if you cannot give it that.

Migrations apply automatically via the `migrator` service: it runs `prisma migrate deploy` once against the healthy `db`, exits, and the `web` service waits on `service_completed_successfully` before starting. No manual migration step is needed.

The `migrator` service builds the **`migrator` target** — a different image from
`web`. The runtime image carries no Prisma CLI, so anything Prisma-CLI-shaped
runs here rather than via `exec web` (#583).

Inspect migration status without applying:

```bash
docker compose -f docker-compose.prod.yml run --rm migrator prisma migrate status
```

### First install: seed the database

Required once, after the first `up`. It creates the default knowledge base row
that runtime code FK-references, plus the built-in agents, capabilities,
templates and provider models:

```bash
docker compose -f docker-compose.prod.yml --profile seed run --rm seeder
```

The `seed` profile means a plain `up` never builds or starts it. Seeding needs
`tsx` and the application source — neither is in the runtime image — so it gets
its own target. Re-running is safe: unchanged seed units are skipped.

### 5. Verify Deployment

```bash
curl http://localhost:3000/api/health
```

Expected response:

```json
{
  "status": "ok",
  "version": "1.0.0",
  "uptime": 12345,
  "timestamp": "2025-01-20T10:30:00.000Z",
  "services": {
    "database": { "status": "operational", "connected": true, "latency": 5 }
  }
}
```

**Note:** `services.database.status` is `operational`, `degraded` (latency > 500ms), or `outage`. Returns HTTP 503 when database is disconnected.

## SSL/HTTPS with Nginx and Let's Encrypt

### Install Nginx and Certbot

```bash
sudo apt install nginx certbot python3-certbot-nginx -y
```

### Configure Nginx

Create `/etc/nginx/sites-available/sunrise`:

```nginx
server {
    listen 80;
    server_name yourdomain.com www.yourdomain.com;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
```

Enable the site:

```bash
sudo ln -s /etc/nginx/sites-available/sunrise /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

### Enable SSL with Certbot

```bash
sudo certbot --nginx -d yourdomain.com -d www.yourdomain.com
```

Certbot automatically:

- Obtains SSL certificate from Let's Encrypt
- Configures Nginx for HTTPS
- Sets up auto-renewal

### Verify SSL

```bash
curl https://yourdomain.com/api/health
```

## Org subdomains (wildcard domain)

Only if you turn org subdomains on (`ORG_SUBDOMAINS_PARENT`, at
`TENANCY_MODE=multi`; see [`domains.md`](../../tenancy/domains.md#turning-org-subdomains-on)).
Every org subdomain is a host under one parent domain, so `*.<parent>` must
reach the app with a wildcard certificate.

- Use a domain you own. A provider's own host (`*.vercel.app`,
  `*.onrender.com`, `*.up.railway.app`, `*.fly.dev`) is on the Public Suffix
  List, so you cannot put org subdomains under it.
- Use the parent for nothing else. The session cookie is set on the parent
  from t-1139, and production HSTS is sent with `includeSubDomains`, so every
  host under it receives members' cookies and must be HTTPS.
- `BETTER_AUTH_URL` stays the install host (`https://app.example.com` or the
  bare parent): the admin and sign-in are served there only.

Self-hosted behind Nginx:

1. Add a wildcard DNS record, `*.example.com`, pointing at the server.
2. A wildcard certificate needs the DNS-01 challenge, so use a Certbot DNS
   plugin for your DNS provider, for example
   `certbot certonly --dns-cloudflare -d 'example.com' -d '*.example.com'`.
   HTTP-01, as in the section above, cannot issue a wildcard.
3. Add `*.example.com` to `server_name`, and keep
   `proxy_set_header Host $host;`. The app decides the org from the original
   `Host` and never reads `X-Forwarded-Host`.
4. **Do not issue one certificate per subdomain** (on-demand TLS, or a
   Certbot run per name). Let's Encrypt allows 50 new certificates per
   registered domain per week, which caps the install at about 50 new names
   a week. Per-domain certificates are for custom domains (t-1142), which are
   each their own registered domain.
5. Set `ORG_SUBDOMAINS_PARENT=example.com` and restart the app.

## Database Backups

### Manual Backup

```bash
docker compose -f docker-compose.prod.yml exec db pg_dump -U postgres sunrise > backup_$(date +%Y%m%d_%H%M%S).sql
```

### Automated Daily Backups

Create `/opt/scripts/backup-sunrise.sh`:

```bash
#!/bin/bash
BACKUP_DIR="/opt/backups/sunrise"
mkdir -p $BACKUP_DIR

# Create backup
docker compose -f /path/to/sunrise/docker-compose.prod.yml exec -T db pg_dump -U postgres sunrise > $BACKUP_DIR/backup_$(date +%Y%m%d).sql

# Keep only last 7 days
find $BACKUP_DIR -name "backup_*.sql" -mtime +7 -delete
```

Add to crontab:

```bash
sudo crontab -e
# Add line:
0 2 * * * /opt/scripts/backup-sunrise.sh
```

### Restore from Backup

```bash
cat backup_20250119.sql | docker compose -f docker-compose.prod.yml exec -T db psql -U postgres sunrise
```

## Updating Deployments

### Standard Update

```bash
cd sunrise

# Pull latest changes
git pull origin main

# Rebuild and restart — the migrator service re-runs `prisma migrate deploy`
# automatically before `web` starts, so new migrations apply without extra steps.
# --wait blocks until `web` is healthy; without it the verify step below races
# Next's boot and fails on a good deploy.
docker compose -f docker-compose.prod.yml up -d --build --wait

# Verify
curl http://localhost:3000/api/health
```

### Zero-Downtime Update (Advanced)

Use rolling updates with Docker Swarm or Kubernetes for zero-downtime deployments.

## Monitoring

### View Logs

```bash
# All services
docker compose -f docker-compose.prod.yml logs -f

# Web only
docker compose -f docker-compose.prod.yml logs -f web

# Database only
docker compose -f docker-compose.prod.yml logs -f db
```

### Health Check

Add to your monitoring system (UptimeRobot, Pingdom, etc.):

- **URL:** `https://yourdomain.com/api/health`
- **Method:** GET
- **Expected:** 200 OK with `"status":"ok"`

### Resource Monitoring

```bash
# Docker stats
docker stats

# System resources
htop
```

## Common Issues

### Container Won't Start

```bash
# Check logs
docker compose -f docker-compose.prod.yml logs web

# Common fixes:
# - Verify .env file exists and is correct
# - Check DATABASE_URL uses 'db' hostname (not localhost)
# - Ensure ports aren't in use
```

### Database Connection Refused

```bash
# Ensure database container is running
docker compose -f docker-compose.prod.yml ps

# Check database logs
docker compose -f docker-compose.prod.yml logs db

# Verify DATABASE_URL hostname is 'db' not 'localhost'
```

### Nginx 502 Bad Gateway

```bash
# Check if app is running
docker compose -f docker-compose.prod.yml ps

# Verify app is listening on port 3000
curl http://localhost:3000/api/health

# Check Nginx config
sudo nginx -t
```

### Out of Disk Space

```bash
# Clean up Docker resources
docker system prune -af

# Remove old images
docker image prune -af
```

## Security Checklist

Before going live:

- [ ] Strong `BETTER_AUTH_SECRET` (32+ characters)
- [ ] Strong database password
- [ ] SSL/HTTPS enabled
- [ ] Firewall configured (allow 80, 443, 22)
- [ ] SSH key authentication (disable password auth)
- [ ] Automated backups configured
- [ ] Monitoring/uptime checks configured
- [ ] Environment variables not in git

## Cost Considerations

| Provider      | Price Range | Notes                             |
| ------------- | ----------- | --------------------------------- |
| DigitalOcean  | $6-24/month | Droplets with Docker preinstalled |
| Hetzner       | $4-20/month | Great value, EU data centers      |
| Linode        | $5-20/month | Good performance                  |
| Vultr         | $5-20/month | Global locations                  |
| AWS Lightsail | $5-40/month | AWS ecosystem integration         |

## Dockerfile Details

The multi-stage Dockerfile is optimized for minimal image size and security.

### Measured image sizes

This is the **only** place in the repo that states **production** image sizes.
Four mutually inconsistent figures used to be scattered across the docs, none of
them close to reality, so everywhere else links here instead of restating a
number. (`DOCKER-TESTING.md` still quotes a dev-image figure; that image is
built from `Dockerfile.dev` and is not what ships.)

**amd64 — what production actually ships.** Taken from the `Docker Build +
Stack Smoke` CI job, which logs `docker image inspect --format '{{.Size}}'` for
all three images on every run. That job is the authoritative source; the figures
below are from 2026-08-12.

| Image                          | Size    | Notes                           |
| ------------------------------ | ------- | ------------------------------- |
| `runner` (what serves traffic) | 298 MB  | 312,535,891 bytes               |
| `migrator`                     | 2.36 GB | Deploy-time only, never pushed  |
| `seeder`                       | 2.44 GB | `migrator` plus the source tree |

For scale: `node:24-alpine` on its own measures 230 MB (arm64, `docker images`),
so the "~100 MB final image" the docs used to claim was never achievable — the
base alone exceeds it.

**The improvement, measured like-for-like.** On the same machine with the same
command (`docker images`, arm64), the runtime image went from **739 MB to
402 MB** — a 46% cut. Inside the container, `/app` went from **372 MB to
133 MB** (75 MB `.next`, 58 MB traced `node_modules`).

The old image carried a partial copy of the Prisma CLI: 171.6 MB of `@prisma/*`
plus 41.9 MB of `prisma/`, none of which worked. What the app actually needs is
**376 KB** of `@prisma` and 5.3 MB of `.prisma`, both supplied by the standalone
trace.

**Do not compare the two blocks above.** `docker images` on Docker Desktop's
containerd store and `docker image inspect .Size` on Linux Docker report
different things for the same image — on one arm64 build they disagreed by 4×.
Compare before-and-after from the same tool on the same host, and take absolute
production figures from CI. Sizes also settle a minute or two after a build
finishes; read them once unpacking has completed.

The `migrator` and `seeder` images look alarming but cost almost nothing on
disk: they derive from `deps`, whose layers the build already materialises, and
`seeder` adds only the source tree on top of `migrator`.

### Base Image

- **`node:24-alpine`**: Alpine Linux base. Alpine uses
  **musl**, not glibc — which is the thing to keep in mind whenever a dependency
  ships a compiled binary.
- **`libc6-compat`**: glibc compatibility shims, carried over from the upstream
  Next.js Dockerfile. Not needed by Node itself — the `node:*-alpine` images are
  built against musl — it is insurance for third-party native binaries that were
  only ever compiled for glibc.

### Native binaries and the `libc` lockfile field

Packages with compiled binaries publish one build per platform, and npm picks
between them using the `os`, `cpu` and **`libc`** fields in
`package-lock.json`. `libc` is the only one that separates a musl build from a
glibc build: `@img/sharp-linux-x64` and `@img/sharp-linuxmusl-x64` are both
just `os: linux, cpu: x64`.

If `libc` goes missing from the lockfile, npm cannot tell them apart and
installs **both** — measured on this repo, that was 2.4 GB of `node_modules`
against 2.0 GB, with `sharp-linux-x64`, `sharp-libvips-linux-x64`,
`swc-linux-x64-gnu` and `oxide-linux-x64-gnu` all landing in a musl image.
Nothing errors, which is why it went unnoticed for a release (#571).

**npm below 11.11.0 deletes `libc` on every lockfile write**, on every platform
— see CONTRIBUTING, "Cutting a release that changes dependencies". Check
`npm -v` before committing a lockfile change, and repair with
`npm run fix:lockfile-libc`.

With the field intact, Alpine gets musl-native builds: `sharp-linuxmusl-x64`
links `libc.musl-x86_64.so.1` and carries no glibc references at all, where the
glibc build links `libc.so.6` and `libm.so.6`.

### Build Stages

| Stage      | Purpose                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------- |
| `deps`     | Install dependencies with `.npmrc` configuration                                            |
| `builder`  | Build Next.js application with standalone output                                            |
| `migrator` | Prisma CLI + schema + migrations; run-once at deploy time (`FROM deps`, so no extra layers) |
| `seeder`   | `migrator` plus the application source, for `tsx prisma/seed.ts`                            |
| `runner`   | Standalone output only — **no Prisma CLI**, no schema, no migrations, no `prisma.config.ts` |

`runner` is deliberately the **last** stage: `docker build .` with no `--target`
builds the last stage, and that has to keep producing the runtime image. Adding
a stage after it would silently change what a bare build returns.

### Key Configuration

**.npmrc handling:**

```dockerfile
COPY package.json package-lock.json* .npmrc ./
```

The `.npmrc` includes `legacy-peer-deps=true` for better-auth and Prisma 7 compatibility.

**Non-root user:**

```dockerfile
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs
USER nextjs
```

Container runs as `nextjs:nodejs` (uid 1001) for security - never as root.

**Standalone output:**

Next.js traces dependencies and creates a minimal production server at `.next/standalone/`. Only required files are included in the final image.

**Health check:**

```dockerfile
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/api/health', ...)"
```

- Checks `/api/health` every 30 seconds
- 10 second timeout per check
- 40 second grace period on startup
- 3 retries before marking unhealthy

## Docker Compose Production Details

### Service Configuration

**Restart policy:**

```yaml
restart: unless-stopped
```

Auto-restarts on failure but not if manually stopped with `docker compose down`.

**Dependency ordering:**

```yaml
depends_on:
  db:
    condition: service_healthy
  migrator:
    condition: service_completed_successfully
```

`web` starts only after (1) `db` passes its health check and (2) the run-once `migrator` service exits successfully. The `migrator` service builds the **`migrator` target** — a different image from `web`, carrying the Prisma CLI that the runtime image deliberately does not (#583) — runs `prisma migrate deploy`, and exits, so `web` never serves traffic against a stale schema. If migrations fail, `web` does not start.

**Environment variables:**

| Method       | Usage                                                                    |
| ------------ | ------------------------------------------------------------------------ |
| `env_file`   | Runtime variables from `.env` file                                       |
| Build `args` | Build-time variables passed to Dockerfile (DATABASE*URL, BETTER_AUTH*\*) |

Build args are needed because Next.js embeds `NEXT_PUBLIC_*` variables and validates environment during build.

### Database Configuration

```yaml
environment:
  - POSTGRES_INITDB_ARGS=-E UTF8
```

Ensures UTF-8 encoding for proper character support.

### Networking

```yaml
networks:
  sunrise-network:
    driver: bridge
```

Bridge network isolates containers while allowing inter-container communication via service names (`web`, `db`).

### Volumes

| Volume               | Purpose                     |
| -------------------- | --------------------------- |
| `postgres_prod_data` | PostgreSQL data persistence |
| `nginx_cache`        | Nginx proxy cache           |

## Nginx Security Configuration

The `nginx.conf` includes security hardening for production deployments.

### Rate Limiting

```nginx
limit_req_zone $binary_remote_addr zone=general:10m rate=10r/s;
limit_req_zone $binary_remote_addr zone=api:10m rate=30r/s;
```

| Zone      | Rate  | Burst | Applied To         |
| --------- | ----- | ----- | ------------------ |
| `general` | 10r/s | 50    | All non-API routes |
| `api`     | 30r/s | 20    | `/api/*` endpoints |

### Security Headers

```nginx
add_header X-Content-Type-Options "nosniff" always;
add_header X-XSS-Protection "1; mode=block" always;
add_header Referrer-Policy "no-referrer-when-downgrade" always;
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
```

| Header                    | Value                      | Purpose                                |
| ------------------------- | -------------------------- | -------------------------------------- |
| X-Content-Type-Options    | nosniff                    | Prevents MIME-type sniffing            |
| X-XSS-Protection          | 1; mode=block              | Legacy XSS filter (for older browsers) |
| Referrer-Policy           | no-referrer-when-downgrade | Controls referrer information          |
| Strict-Transport-Security | max-age=31536000 (1 year)  | Enforces HTTPS for all requests        |

nginx sets no `X-Frame-Options`. The app sends `DENY` on every response and
leaves it off a page a fork lets named sites frame (`lib/app/frame-ancestors.ts`,
see [Security overview](../../security/overview.md)), so a value added here would
contradict the app's on every page and block that one. Don't add it back.

### Let's Encrypt Support

```nginx
location /.well-known/acme-challenge/ {
    root /var/www/certbot;
}
```

Allows Certbot to verify domain ownership for SSL certificate issuance and renewal.

### SSL/TLS Configuration

```nginx
ssl_protocols TLSv1.2 TLSv1.3;
ssl_ciphers HIGH:!aNULL:!MD5;
ssl_session_cache shared:SSL:10m;
ssl_session_timeout 10m;
```

- Only TLS 1.2 and 1.3 (no legacy SSL or TLS 1.0/1.1)
- Secure cipher suites, excludes weak algorithms
- 10MB shared session cache for performance

### Health Endpoint

```nginx
location /api/health {
    proxy_pass http://nextjs;
    access_log off;
}
```

Health checks bypass rate limiting and access logging to reduce noise.

## Nginx Performance Configuration

### Gzip Compression

```nginx
gzip on;
gzip_comp_level 6;
gzip_types text/plain text/css text/xml text/javascript
           application/json application/javascript application/xml+rss
           application/rss+xml font/truetype font/opentype
           application/vnd.ms-fontobject image/svg+xml;
```

Level 6 compression balances CPU usage and compression ratio. Applies to text, JSON, JavaScript, fonts, and SVG.

### Static Asset Caching

```nginx
location /_next/static {
    proxy_pass http://nextjs;
    add_header Cache-Control "public, max-age=31536000, immutable";
}

location /_next/image {
    proxy_pass http://nextjs;
    add_header Cache-Control "public, max-age=31536000, immutable";
}
```

| Path            | Cache Duration | Notes                              |
| --------------- | -------------- | ---------------------------------- |
| `/_next/static` | 1 year         | JS/CSS bundles with content hashes |
| `/_next/image`  | 1 year         | Optimized images from Next.js      |

The `immutable` directive tells browsers these files never change (Next.js uses content hashes in filenames).

### Upload Limit

```nginx
client_max_body_size 10M;
```

Maximum request body size of 10MB. Increase if you need larger file uploads.

### Upstream Configuration

```nginx
upstream nextjs {
    server web:3000;
}
```

Uses Docker service name `web` from `docker-compose.prod.yml` for container-to-container communication.

## SSL/HTTPS Options

Two approaches for SSL termination:

### Option A: External Nginx (Recommended)

Install Nginx on the host OS, use Certbot for certificate management.

**Advantages:**

- Easier certificate management with Certbot auto-renewal
- Simpler debugging (Nginx outside containers)
- Standard Linux administration patterns

**Setup:**

```bash
sudo apt install nginx certbot python3-certbot-nginx -y
sudo certbot --nginx -d yourdomain.com
```

Certbot automatically configures Nginx and sets up renewal cron job.

### Option B: Containerized Nginx

Use the nginx service in `docker-compose.prod.yml` with mounted certificates.

**Advantages:**

- Fully containerized deployment
- Consistent across environments
- All configuration in version control

**Setup:**

1. Obtain certificates (manually or via Certbot on host)
2. Place in `./ssl/` directory:
   - `./ssl/fullchain.pem`
   - `./ssl/privkey.pem`
3. Uncomment the SSL volume mount in `docker-compose.prod.yml`:

```yaml
volumes:
  - ./nginx.conf:/etc/nginx/nginx.conf:ro
  - ./ssl:/etc/nginx/ssl:ro # Uncomment this line
```

4. Update `nginx.conf` with your domain name

**Certificate renewal:** You must manually update certificates or set up a renewal script that copies new certs to `./ssl/` and restarts the nginx container.

## Related Documentation

- [Docker Documentation](https://docs.docker.com/)
- [Nginx Documentation](https://nginx.org/en/docs/)
- [Let's Encrypt](https://letsencrypt.org/docs/)
- [Deployment Overview](../overview.md)
