# Black Editor

A private web editor for the notes on [jussiroine.com](https://jussiroine.com), at **https://editor.jussiroine.com**.

Notes are written in markdown with a front-matter form, previewed with the site's own rendering pipeline and styles, and published to the [`jussiroine/blackhole`](https://github.com/jussiroine/blackhole) repository: first to the dev site (`blackhole-dev`) through a preview branch, then to production (`master`). Images and file attachments go to the `jussiroineimg` storage account. It runs in any browser, including on a tablet, with nothing to install.

The full design and phase plan is in the blackhole repo: [`docs/black-editor-web-plan.md`](https://github.com/jussiroine/blackhole/blob/master/docs/black-editor-web-plan.md).

> The earlier Electron desktop app is archived on branch [`archive/electron`](https://github.com/jussiroine/black-editor/tree/archive/electron), tag `electron-final`. It is no longer maintained.

## Architecture

```
Browser (React SPA)                          black-editor Web App (Linux, Node 24, B1)
  notes browser, editor,        HTTPS          ├─ App Service Authentication (Easy Auth, Entra ID)
  front-matter form, preview  ──────────▶      ├─ /api  (Hono, TypeScript)
         │                    Cloudflare       │    ├─ GitHub App (installation token) → jussiroine/blackhole
         │                    (proxied,        │    │     contents: read/write, actions: read/write
         │                     Full strict)    │    ├─ Managed identity → Storage jussiroineimg
         ▼                                     │    │     img (public images), editor-drafts (private)
  editor.jussiroine.com                        │    └─ Managed identity → Key Vault (GitHub App + Easy Auth secrets)
                                               └─ serves the built SPA (dist/web)
```

- **One process** serves the SPA and the API: `node dist/server/index.js`.
- **No personal tokens and no connection strings.** GitHub access is a GitHub App whose private key lives in Key Vault; storage and Key Vault are reached with the web app's system-assigned managed identity.
- **Shared code with the site.** `vendor/blackhole` is a git submodule of `jussiroine/blackhole`, pinned to a commit. The editor imports the site's content schema, note helpers, topics, `rehype-notes`, the Shiki theme and `style.css` from it, so the preview can't drift from the site.

### Repository layout

```
server/            Hono API on Node 24: config, auth, GitHub App, notes index, drafts, images, publishing, setup flow
web/               Vite + React 19 SPA (web/src: App, browser/, later editor/, frontmatter/, preview/, media/, publish/)
shared/            Types and API contract shared by server and web (comments.ts also with comments-api)
comments-api/      Public comments API: Azure Functions (Node 24, Flex Consumption) at comments.jussiroine.com
vendor/blackhole/  git submodule: the site repo (schema, helpers, styles)
infra/             Bicep (main.bicep + modules/) and deploy.sh
.github/workflows/deploy.yml   Build, test and deploy to the web app (and the comments Function)
```

### API

The contract is [`shared/api.ts`](shared/api.ts) (endpoints) and [`shared/types.ts`](shared/types.ts) (bodies). Everything under `/api` except `/api/health` needs sign-in, and every non-GET needs the CSRF header.

- **Notes:** `GET /api/notes` (index of `src/content/blog` on the site branch, cached by head commit), `GET /api/notes/:id`.
- **Drafts:** `GET/PUT/DELETE /api/drafts/:id`, `GET /api/drafts`. JSON blobs `drafts/<id>.json` in the private `editor-drafts` container; the server stamps `updatedAt` and keeps `lastPublish`.
- **Images:** `POST /api/images` (multipart). The format is detected from the bytes: JPEG, PNG, GIF, WebP and AVIF only (no SVG), 20 MB at most. The server auto-orients, scales to 2,400 px wide at most, strips all metadata (EXIF, GPS, XMP, ICC) and keeps animation, then stores `img/<yyyy>/<mm>/<slug>[-n].<ext>` without ever overwriting, with a one-year immutable `Cache-Control`. `GET /api/images?prefix=yyyy/mm/` lists a month, newest first.
- **File attachments:** `POST /api/files` (multipart), for PDFs, archives, Office documents, scripts and other files a note links to. Only the extensions in `ATTACHMENT_EXTENSIONS` (`shared/api.ts`) are accepted: no HTML, SVG, JavaScript or executables, since the files are public. The content must match the extension (PDF, ZIP and other magic bytes; UTF-8 text for text formats), and the content type comes from the extension: text formats are served as `text/plain` (JSON and CSV with their own types), and archives and Office files download. The file is stored as uploaded, at most 50 MB, under `img/files/<yyyy>/<mm>/<slug>[-n].<ext>` in the images container, never overwriting. In the editor, the toolbar's paperclip, paste and drop attach a file as a `[name](url)` link (images still go through the image pipeline), and the Media dialog has a Files view. `GET /api/files?prefix=yyyy/mm/` lists a month.
- **Publishing:** `POST /api/publish` validates the path and the front matter against the site's schema (422), refuses a stale `baseSha` with the current file (409), and commits one file through the contents API as `Note: <title>` or `Update: <title>`. Target `site` commits to `GITHUB_BRANCH`: on `master` the push deploys prod, otherwise the server dispatches a dev deploy of that branch. Target `dev` force-resets `editor/<note id>` to the branch head, commits there and dispatches a dev deploy of it.
- **Deploy status:** `GET /api/deploys/:correlation` finds the workflow run (by commit for a prod push, by the `[correlation]` in the run name for a dispatch) and returns its steps.
- **Comment moderation:** `/api/comments/...`, specified in [`shared/comments.ts`](shared/comments.ts) ("Editor moderation API"), implemented in `server/comments.ts` over the `Comments`, `Inbox` and `Guards` tables that the public comments API writes. Lists (pending and spam from the Inbox, approved and rejected from Comments, newest first, 50 a page), counts for the navigation badge, status changes (single and bulk), owner replies one level deep (replying approves a pending comment), delete (with its replies), and blocks by sender, email or word (blocking from a comment also marks it spam; an IP hash never leaves the server). Each change writes the Comments row before the Inbox row and is safe to repeat; listing the queue repairs Inbox rows that disagree. The page is `/comments` (the ntfy push links there): Inbox, Likely spam, Approved, Rejected and Blocked tabs, with keys `j`/`k`, `a`, `r`, `s`, `x` and `Enter`. Without `COMMENTS_TABLES_URL` the routes answer 503 and the page says comments aren't set up yet.

## Local development

Requirements: Node 24 and npm.

```bash
git clone --recurse-submodules https://github.com/jussiroine/black-editor.git
cd black-editor
npm install
touch .env.local          # then fill it in, see below
npm run dev               # API on :8080, Vite on http://localhost:5173
```

`.env.local` (git-ignored) replaces Easy Auth, the GitHub App and Key Vault locally:

```ini
# Stands in for the signed-in Entra user (there is no Easy Auth locally).
DEV_USER_OID=<your Entra object id>
DEV_USER_NAME=Jussi
# A fine-grained GitHub token with Contents read (and later write) on jussiroine/blackhole,
# used instead of the GitHub App.
GITHUB_TOKEN=github_pat_...
# Optional: a Key Vault to use; without it, secrets live in memory.
# KEY_VAULT_URL=https://kv-black-editor-xxxx.vault.azure.net/
# Optional: use the real drafts and images containers; without it, both live in memory
# and uploaded images are served from /api/dev-images/.
# DEV_AZURE_STORAGE=1
# Optional, with DEV_AZURE_STORAGE=1: moderate the real comments tables. Without both,
# /comments uses an in-memory store with a few sample comments.
# COMMENTS_TABLES_URL=https://<account>.table.core.windows.net
```

With `DEV_AZURE_STORAGE=1`, storage calls use `DefaultAzureCredential`, so `az login` gives the dev server your own identity (you need *Storage Blob Data Contributor* on the containers you touch). Publishing always goes to the real repository and branch: with a token that can write, `POST /api/publish` commits and starts deploys.

Other commands:

| Task | Command |
|---|---|
| Typecheck | `npm run typecheck` |
| Tests | `npm test` |
| Production build | `npm run build` (writes `dist/server/index.js` and `dist/web/`) |
| Run the build | `npm start` |
| Update the site submodule | `git submodule update --remote vendor/blackhole`, then commit the new pointer |

## Deployment

### Azure resources

| Resource | Name |
|---|---|
| Resource group | `black-editor` (same region as `jussiroineimg`: Sweden Central) |
| App Service plan | `asp-black-editor` (Linux, B1) |
| Web App | `black-editor` (`NODE\|24-lts`, startup `node dist/server/index.js`, health `/api/health`) |
| Key Vault | `kv-black-editor-<suffix>` (RBAC mode) |
| Storage | existing `jussiroineimg`: containers `img` (public) and `editor-drafts` (private, created here) |
| Entra apps | `black-editor-auth` (Easy Auth sign-in), `github-black-editor-deploy` (GitHub Actions OIDC) |

All of it is defined in [`infra/main.bicep`](infra/main.bicep) and provisioned by [`infra/deploy.sh`](infra/deploy.sh). The script is idempotent; run it after `az login` as a subscription Owner who can create app registrations:

```bash
az login --tenant 59324443-539e-47f2-8322-d315d3ca05b6
infra/deploy.sh                       # 1st run: everything except the custom domain
infra/deploy.sh --bind-domain         # after the DNS records exist (see Cloudflare below)
infra/deploy.sh --restrict-cloudflare # after the CNAME is proxied
```

What it does, in order:

1. Looks up the `jussiroineimg` resource group and region.
2. Creates or updates the `black-editor-auth` app registration (single tenant, redirect URIs for `editor.jussiroine.com` and `black-editor.azurewebsites.net`, ID tokens, `api://<appId>`), its service principal with *assignment required*, and assigns you to it.
3. Deploys `main.bicep` at subscription scope.
4. Creates a 2-year client secret for `black-editor-auth` and stores it in Key Vault as `easyauth-client-secret`, if it isn't there yet.
5. Creates or updates `github-black-editor-deploy`: a federated credential for `repo:jussiroine/black-editor:environment:production` and *Website Contributor* on the web app only.
6. Prints the GitHub secrets and the Cloudflare DNS records to create.

The custom-domain binding and the Cloudflare restriction are sticky: once applied, later runs keep them (use `--unrestrict` to lift the restriction).

### GitHub Action

[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) runs on every push to `master`, and on demand (*Run workflow*, any branch):

1. **Build** (Node 24): checkout with submodules, `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, `npm ci --omit=dev`, then zip `dist/`, `node_modules/` and `package.json`.
2. **Deploy** (environment `production`): OIDC login, `az webapp deploy --type zip` (the app runs from the package, `WEBSITE_RUN_FROM_PACKAGE=1`), then poll `/api/health` until it reports the commit just built (15-minute timeout). Azure's own start-up tracking is not waited on.
3. **Deploy comments** (only when the repo variable `COMMENTS_FUNCTION_APP` is set): the build job also installs, typechecks and bundles `comments-api/`; this job deploys the package with `Azure/functions-action` and polls `/v1/health` for the commit (variable `COMMENTS_HEALTH_URL` overrides `https://comments.jussiroine.com/v1/health`). See [Comments API](#comments-api).

Repository settings:

| Kind | Name | Value |
|---|---|---|
| Environment | `production` | (create it; optionally restrict it to `master`) |
| Secret | `AZURE_CLIENT_ID` | client id of `github-black-editor-deploy` (printed by `deploy.sh`) |
| Secret | `AZURE_TENANT_ID` | `59324443-539e-47f2-8322-d315d3ca05b6` |
| Secret | `AZURE_SUBSCRIPTION_ID` | `bd7739f4-dcb8-42c7-8b0a-95c5a91f1716` |
| Variable | `HEALTH_URL` | Optional. Defaults to `https://editor.jussiroine.com/api/health`. Set it to `https://black-editor.azurewebsites.net/api/health` until the custom domain works, then delete it |

### Cloudflare DNS and the custom domain

In the `jussiroine.com` zone:

1. After the first `deploy.sh` run, create the two records it prints:
   - `TXT asuid.editor` = the web app's custom domain verification id
   - `CNAME editor` → `black-editor.azurewebsites.net`, **DNS only (grey cloud)**
2. Run `infra/deploy.sh --bind-domain`. It binds the host name, issues the free App Service managed certificate and binds it with SNI. Issuance needs the CNAME to resolve to `azurewebsites.net`, which is why the record must stay grey for now.
3. Switch the CNAME to **Proxied (orange cloud)** and set SSL/TLS mode to **Full (strict)**.
4. Run `infra/deploy.sh --restrict-cloudflare`. The web app then only accepts Cloudflare's IP ranges, so `black-editor.azurewebsites.net` no longer bypasses Cloudflare. The SCM (deploy) site stays reachable, with basic auth off.
5. Optionally add a Cloudflare Access policy for the host as a second gate in front of Easy Auth.

**Certificate renewal:** App Service renews the managed certificate itself, but renewal also checks that the CNAME points at `azurewebsites.net`. While the record is proxied, that check can fail. If the portal reports a failed renewal, set the record to DNS only until it renews, then proxy it again. If this proves fragile, replace the managed certificate with a Cloudflare Origin CA certificate.

The Cloudflare IP ranges are embedded in `infra/main.bicep` (`cloudflareIpRanges`). Refresh them from <https://www.cloudflare.com/ips-v4> and <https://www.cloudflare.com/ips-v6> and re-run `deploy.sh` if Cloudflare changes them.

### One-time GitHub App setup

After the first deploy, while signed in, open **https://editor.jussiroine.com/setup/github-app** (or the `azurewebsites.net` address before the domain works). It uses GitHub's app-manifest flow to create the `black-editor` GitHub App (Contents read/write, Actions read/write, Metadata read) and stores its credentials in Key Vault. Then install the app on `jussiroine/blackhole` only.

## Comments API

Readers' comments on jussiroine.com go to a small public API at **https://comments.jussiroine.com**, in [`comments-api/`](comments-api/): an Azure Functions app (Node.js v4 programming model, TypeScript, bundled by esbuild into one `dist/index.js`) on a Flex Consumption plan. The contract, shared with the editor's moderation page and mirrored by the site's comment section, is [`shared/comments.ts`](shared/comments.ts).

| Route | |
|---|---|
| `GET /v1/notes/:noteId/comments` | Approved comments, oldest first, owner replies right after their parent. `Cache-Control: public, max-age=60, s-maxage=60` |
| `POST /v1/notes/:noteId/comments` | `CommentSubmission` → 202 `{ status: 'received' }`, also for silently dropped ones; 400 with per-field messages, 403 `challenge` / `closed`, 413, 429, 503 |
| `GET /v1/health` | `{ ok, commit }`; 503 when the configuration is invalid |

A POST runs the cheapest checks first: 16 KB cap, JSON, honeypot (`website`), fields (`LIMITS`), the note is open (listed in the site's `/comments.json`, read from every origin in `COMMENTS_SITE_URLS` and cached ten minutes, and, when `COMMENTS_OPEN_DAYS` is not 0, dated within it; it is 0, so every listed note is open), Cloudflare Turnstile siteverify (action `comment`, an allowed hostname, `cdata` = the note id), the blocklist (a blocked sender or email is dropped; blocked words count towards the score), rate limits (per IP hash per 10 minutes and per day, and site-wide per day, in the `Guards` table), a duplicate body on the same note within 24 hours (dropped), then the content score (`comments-api/src/spam.ts`). The comment is stored as `pending`, or `spam` at `SPAM_THRESHOLD`, with an Inbox row; a pending one pings ntfy (name and note title only, at most once per `NOTIFY_COOLDOWN_MINUTES`). A nightly timer purges spam and rejected comments after `PURGE_AFTER_DAYS` and rate rows after two days.

The client IP comes from `CF-Connecting-IP` (trusted once the Function only accepts Cloudflare's ranges), else the first `X-Forwarded-For` entry, and is only ever stored or logged as an HMAC-SHA256 with `IP_HASH_KEY`.

**Settings** (app settings from `infra/modules/comments.bicep`, validated at start-up in `comments-api/src/config.ts`):

| Variable | Value |
|---|---|
| `COMMENTS_TABLES_URL` | `https://stcomments<suffix>.table.core.windows.net` |
| `COMMENTS_SITE_URLS` | `https://jussiroine.com,https://blackhole-dev.azurewebsites.net` |
| `ALLOWED_HOSTNAMES` | `jussiroine.com,blackhole-dev.azurewebsites.net` |
| `TURNSTILE_SECRET` | Key Vault reference to `comments-turnstile-secret` |
| `IP_HASH_KEY` | Key Vault reference to `comments-ip-hash-key` (generated by `deploy.sh --comments`) |
| `NTFY_TOPIC_URL` / `NTFY_TOKEN` | Optional Key Vault references to `comments-ntfy-topic-url` / `comments-ntfy-token`; unresolved means off |

**Development:** `cd comments-api && npm install`, then `npm run typecheck` and `npm run build`. The tests (`comments-api/src/*.test.ts`) run with the root `npm test`; they use fakes, so they don't need comments-api's own `node_modules`. To run it locally, use Azure Functions Core Tools (`func start` after a build) with a git-ignored `comments-api/local.settings.json` holding the settings above (plus `AzureWebJobsStorage`) and an `az login` that has *Storage Table Data Contributor* on the account.

**Infrastructure:** off until `infra/deploy.sh --comments` (Bicep parameter `deployComments`). Then, in `black-editor`: storage account `stcomments<suffix>` (shared-key access off, TLS 1.2, no public blobs) with the `Comments`, `Inbox` and `Guards` tables and the `app-package` deployment container; Flex Consumption plan `asp-black-editor-comments` and Function App `black-editor-comments` (Node 24, system-assigned identity for host storage, deployment and tables, at most 10 instances of 512 MB); Application Insights with local auth off; CORS for the prod and dev site origins. Roles: the Function gets *Storage Blob Data Owner* and *Storage Table Data Contributor* on the account, *Key Vault Secrets User* on the vault and *Monitoring Metrics Publisher* on Application Insights; the editor gets *Storage Table Data Contributor* on the account (its `COMMENTS_TABLES_URL` is set to match); the deploy identity gets *Website Contributor* on the Function App. `deploy.sh` prints the remaining manual steps:

1. A Turnstile widget for `jussiroine.com` and `blackhole-dev.azurewebsites.net`; its secret key goes to Key Vault as `comments-turnstile-secret`, its site key into the site.
2. Optionally an ntfy topic (a long random name) in `comments-ntfy-topic-url`, and a token in `comments-ntfy-token` for a protected topic. Re-run `deploy.sh` to refresh the references.
3. The repo variable `COMMENTS_FUNCTION_APP=black-editor-comments`, which turns on the workflow's `deploy-comments` job (Azure/functions-action, then a wait for this commit on `/v1/health`), and `COMMENTS_HEALTH_URL=https://black-editor-comments.azurewebsites.net/v1/health` until the domain works.
4. Cloudflare DNS: `TXT asuid.comments` and a DNS-only `CNAME comments`; `infra/deploy.sh --comments-bind-domain`; add the App Service managed certificate in the portal (Flex Consumption certificates are site-scoped, with no CLI yet); `infra/deploy.sh` again to keep its thumbprint; proxy the record (Full strict); `infra/deploy.sh --comments-restrict-cloudflare`; delete `COMMENTS_HEALTH_URL`.

Cloudflare doesn't vary its cache on `Origin`, so if you add a cache rule for the GET, keep the dev site's requests out of it (or include the `Origin` header in the cache key): the platform's CORS answer names one origin.

## Security model

- **Sign-in:** App Service Authentication with Entra ID is required for every path except `/api/health`. The `black-editor-auth` enterprise app has *assignment required*, and only the owner is assigned.
- **Allowlist:** the server also refuses any request whose `X-MS-CLIENT-PRINCIPAL-ID` isn't in `ALLOWED_USER_OIDS` (defence in depth). Easy Auth strips client-supplied `X-MS-*` headers.
- **CSRF:** mutating API requests need a custom header and a same-origin request.
- **Network:** Cloudflare proxies `editor.jussiroine.com` (Full strict); the web app accepts only Cloudflare IP ranges. HTTPS only, TLS 1.2+, HTTP/2, FTP off, basic-auth publishing (FTP and SCM) off.
- **Secrets:** none in the repo or in app settings. The Easy Auth client secret is a Key Vault reference; the GitHub App credentials are read from Key Vault at runtime. Key Vault uses RBAC: the web app's identity has *Key Vault Secrets Officer* (the setup flow writes secrets), and so does the deployer.
- **Storage:** the managed identity has *Storage Blob Data Contributor* on the `img` and `editor-drafts` containers only, not on the account.
- **GitHub:** a GitHub App installed on one repository, with short-lived installation tokens. Commits are authored as the owner.
- **Deploying the editor:** GitHub Actions OIDC (no stored credentials), with *Website Contributor* on this one web app.
