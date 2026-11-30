# Railway Deployment Guide

**Platform:** Railway
**Best For:** Developer-friendly, built-in PostgreSQL, simple scaling
**Estimated Setup Time:** 10-15 minutes

## Prerequisites

- Railway account ([railway.app](https://railway.app))
- GitHub repository with your Sunrise project

## Deployment Steps

### 1. Create New Project

1. Go to [railway.app/new](https://railway.app/new)
2. Click "Deploy from GitHub repo"
3. Select your Sunrise repository
4. Railway auto-detects Dockerfile and starts deployment

### 2. Add PostgreSQL Database

1. In your Railway project, click "New"
2. Select "Database" > "PostgreSQL"
3. Railway provisions database and adds `DATABASE_URL` automatically

### 3. Configure Environment Variables

Click on your web service > Variables tab, add:

**Required (DATABASE_URL auto-added):**

```
BETTER_AUTH_SECRET=<generate with: openssl rand -base64 32>
BETTER_AUTH_URL=https://<your-service>.up.railway.app
NEXT_PUBLIC_APP_URL=https://<your-service>.up.railway.app
NODE_ENV=production
```

**Optional (for email):**

```
RESEND_API_KEY=re_...
EMAIL_FROM=noreply@yourdomain.com
```

**Optional (for OAuth):**

```
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
```

**Optional (for file uploads):**

```
STORAGE_PROVIDER=s3  # Options: s3, vercel-blob, local
# See .env.example for full S3/Vercel Blob configuration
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

### 4. Run Database Migrations

**Leave the Pre-Deploy Command empty.** It runs inside the deployed image, and
the Sunrise runtime image contains no Prisma CLI — it ships only Next's
standalone trace (#583), so the hook would fail and abort the deploy.

Railway's own CLI is the easy path, because `railway run` executes the command
**on your machine** with Railway's environment injected — so it uses your
checkout's `node_modules`, which do have the CLI:

```bash
railway run npm run db:migrate:deploy   # before `railway up` / before pushing
```

In CI, either install the Railway CLI and run the same command, or use the
portable migrator-image recipe from
[deployment/overview.md](../overview.md#migration-strategy) against the Railway
Postgres public URL. Leave the Start Command at the Dockerfile default
(`node server.js`).

Write backward-compatible migrations (see [database/migrations.md](../../database/migrations.md)) so a deploy failure between migration and promotion is safe.

### 5. Generate Domain

1. Click on your web service
2. Go to Settings > Domains
3. Click "Generate Domain" for a `.up.railway.app` URL
4. Or add a custom domain

### 6. Deploy

Push to your connected branch:

```bash
git push origin main
```

Railway automatically rebuilds and deploys.

## Railway-Specific Configuration

### Build Settings

Railway auto-detects:

- **Dockerfile:** Uses production Dockerfile
- **Build:** Multi-stage build runs automatically
- **Start:** Uses CMD from Dockerfile

### Health Checks

Railway supports custom health check configuration. Configure in service settings:

- **Path:** `/api/health`
- **Interval:** 30 seconds (recommended)
- **Timeout:** 10 seconds

The app returns HTTP 200 when healthy and HTTP 503 when the database is disconnected. Railway will automatically mark the service as unhealthy on 503 responses.

### Environment Groups

For multiple environments (staging, production):

1. Create Environment Group in project settings
2. Add shared variables
3. Link to services

## Verifying Deployment

1. Check deployment logs in Railway dashboard
2. Visit `https://<your-service>.up.railway.app/api/health`
3. Expected response:
   ```json
   {
     "status": "ok",
     "version": "1.0.0",
     "services": {
       "database": { "status": "operational", "connected": true }
     }
   }
   ```
   **Note:** `services.database.status` is `operational`, `degraded`, or `outage`. Returns HTTP 503 on database failure.

## Common Issues

### Database Connection Fails

- Verify `DATABASE_URL` is set (auto-populated by Railway)
- Check PostgreSQL service is running
- View database logs for connection errors

### Build Fails

- Check build logs in Railway dashboard
- Verify Dockerfile builds locally: `docker build -t sunrise .`
- Ensure all dependencies are in `package.json`

### Environment Variables Not Available

- Variables set after deployment need a redeploy
- Use "Redeploy" button after adding variables
- `NEXT_PUBLIC_*` vars require rebuild

### Out of Memory

- Railway hobby plan has 512MB RAM limit
- Monitor memory in Metrics tab
- Upgrade plan or optimize app

## Custom Domain Setup

1. Go to Service > Settings > Domains
2. Click "Add Custom Domain"
3. Enter your domain (e.g., `app.yourdomain.com`)
4. Add DNS records as shown:
   - CNAME record pointing to Railway
5. SSL is automatically provisioned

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

On Railway (supported for wildcards):

1. Service > Settings > Domains: add `*.example.com` as a custom domain and
   add the DNS records it shows.
2. A wildcard and an explicit subdomain under it cannot belong to different
   services, so keep every host under the parent on this one service.
3. Set `ORG_SUBDOMAINS_PARENT=example.com` and redeploy.

## Cost Considerations

| Tier       | Price        | Includes                     |
| ---------- | ------------ | ---------------------------- |
| Hobby      | $5/month     | 512MB RAM, $5 usage included |
| Pro        | $20/month    | 8GB RAM, team features       |
| PostgreSQL | ~$5-15/month | Based on storage and compute |

## Railway CLI Commands

```bash
# Install CLI
npm install -g @railway/cli

# Login
railway login

# Link to project
railway link

# Run commands in Railway environment.
# These execute on YOUR machine with Railway's env injected, so they use your
# checkout's node_modules — not the deployed image, which has no Prisma CLI.
railway run npm run db:migrate:deploy
railway run npm run db:seed

# View logs
railway logs

# Open dashboard
railway open
```

## Related Documentation

- [Railway Docs](https://docs.railway.app/)
- [Railway PostgreSQL](https://docs.railway.app/databases/postgresql)
- [Railway CLI Reference](https://docs.railway.app/develop/cli)
