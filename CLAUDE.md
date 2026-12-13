# CLAUDE.md: black-editor (editor.jussiroine.com)

Private web editor for the notes in `jussiroine/blackhole` (the jussiroine.com Astro site). It's one Node 24 process on Azure App Service that serves a React SPA and a Hono API, behind Easy Auth and Cloudflare. Design and phases: `vendor/blackhole/docs/black-editor-web-plan.md`.

The Electron app that used to live here is archived on branch `archive/electron` (tag `electron-final`). Don't bring its code or dependencies back (Electron, Tiptap, gray-matter, OpenAI/Ollama).

## Commands

| Task | Command |
|---|---|
| Install | `npm install` (after `git submodule update --init`) |
| Dev (API :8080 + Vite :5173) | `npm run dev` |
| Typecheck | `npm run typecheck` |
| Tests (Vitest) | `npm test` |
| Build | `npm run build` → `dist/server/index.js`, `dist/web/` |
| Run the build | `npm start` |
| Validate infra | `az bicep build --file infra/main.bicep` |
| Lint the deploy script | `bash -n infra/deploy.sh && shellcheck infra/deploy.sh` |
| Comments API: install, typecheck, build | `cd comments-api && npm install && npm run typecheck && npm run build` → `comments-api/dist/index.js` |
| Comments API: tests | root `npm test` (includes `comments-api/src/**/*.test.ts`) |

Run typecheck, tests and the build before calling work done; CI runs the same.

## Stack

- **Server:** Node 24, Hono, TypeScript, bundled by esbuild (`--packages=external`, so production `node_modules` ships in the zip). `@azure/identity` (`DefaultAzureCredential`), `@azure/keyvault-secrets`, `@azure/storage-blob`, Octokit with GitHub App auth, `zod`, `yaml`.
- **Web:** Vite, React 19, TypeScript. CodeMirror 6 for the editor (phase 2 onwards), the preview in a Web Worker with the site's unified/remark/rehype pipeline and Shiki theme.
- **Shared with the site:** `vendor/blackhole` (git submodule). Import through the `@vendor/*` alias (`vendor/blackhole/src/*`): `content.schema.ts`, `utils/notes-core.ts`, `utils/topics.ts`, `utils/rehype-notes.ts`, `utils/shiki-theme.ts`, `styles/style.css`. Never copy those files into this repo, and never edit them here; change them in blackhole and bump the submodule.
- **Infra:** Bicep (`infra/main.bicep`, subscription scope, modules in `infra/modules/`), `infra/deploy.sh`, GitHub Actions (`.github/workflows/deploy.yml`).

## Layout

```
server/    index.ts (entry, store wiring), app.ts (routes), config.ts (env contract), auth.ts, secrets.ts,
           github.ts, notes-index.ts, setup.ts (GitHub App manifest flow), drafts.ts, images.ts
           (upload pipeline, media library), files.ts (file attachments, img/files/), publish.ts (publish + deploy status),
           comments.ts (comment moderation: Table Storage store, rules, /api/comments routes); *.test.ts beside the code
web/src/   App.tsx, browser/ (notes browser), comments/ (moderation page at /comments); later editor/, frontmatter/, preview/, media/, publish/
shared/    api.ts (API contract, CSRF header), types.ts, comments.ts (comments contract, shared with comments-api/)
comments-api/   public comments API (comments.jussiroine.com), its own package.json/lockfile and tsconfig.
           src/index.ts (function registration, wiring), handlers.ts (GET/POST/health, the POST pipeline),
           config.ts (env contract), spam.ts (content score), validate.ts, notes.ts (/comments.json cache),
           turnstile.ts, ntfy.ts, store.ts (storage interface, key helpers), table-store.ts (Azure Tables),
           purge.ts (nightly timer); testing/memory-store.ts (fake); *.test.ts beside the code. host.json
infra/     main.bicep, modules/{app,storage,hostname-sni,comments}.bicep, deploy.sh
vendor/blackhole/   submodule, pinned
```

### Comments API (`comments-api/`)

- Azure Functions, Node.js v4 programming model, Flex Consumption, Node 24. esbuild bundles everything except `@azure/functions-core` (supplied by the host) into one CommonJS `dist/index.js` (`package.json` `main`); the deploy package is `dist/`, `host.json` and `package.json`, no `node_modules`. `host.json` sets `routePrefix: ""`, so routes are `/v1/...`.
- It imports `../../shared/comments` by relative path (no aliases). Keep `handlers.ts`, `spam.ts`, `validate.ts`, `notes.ts`, `turnstile.ts`, `ntfy.ts`, `purge.ts` and `store.ts` free of Azure SDK imports: the root Vitest run loads them without comments-api's `node_modules`. Only `index.ts` and `table-store.ts` import `@azure/*`.
- Settings (validated in `config.ts`, set by `infra/modules/comments.bicep`): `COMMENTS_TABLES_URL`, `COMMENTS_SITE_URLS`, `ALLOWED_HOSTNAMES`, `TURNSTILE_SECRET`, `IP_HASH_KEY`; optional `NTFY_TOPIC_URL`, `NTFY_TOKEN`. Secrets are Key Vault references (`comments-turnstile-secret`, `comments-ip-hash-key`, `comments-ntfy-topic-url`, `comments-ntfy-token`); an unresolved reference counts as unset. With invalid settings every route answers 503 and the log names the settings.
- Never store or log a raw IP, an email or comment text in logs; only the HMAC of the IP (`ipHash`). ntfy gets the name and note title only.
- Tables are created by Bicep, not by the code. CORS (prod and dev site origins) and the Cloudflare-only restriction are App Service settings in Bicep; the code sets no CORS headers.

Path aliases: `@shared/*` → `shared/*`, `@vendor/*` → `vendor/blackhole/src/*`.

## Environment contract (App Service app settings)

Set by `infra/modules/app.bicep`; validated with zod in `server/config.ts`, where production requires all of them except the optional commit author and `COMMENTS_TABLES_URL`. If you add a setting, update both files and the table below.

| Variable | Value |
|---|---|
| `PORT` | Set by App Service (8080) |
| `NODE_ENV` | `production` |
| `PUBLIC_BASE_URL` | `https://editor.jussiroine.com` |
| `KEY_VAULT_URL` | `https://kv-black-editor-<suffix>.vault.azure.net/` |
| `GITHUB_REPO` / `GITHUB_BRANCH` / `DEPLOY_WORKFLOW` | `jussiroine/blackhole` / `master` / `deploy-azure-webapp.yml` |
| `STORAGE_ACCOUNT_URL` | `https://jussiroineimg.blob.core.windows.net` |
| `IMAGES_CONTAINER` / `DRAFTS_CONTAINER` | `img` / `editor-drafts` |
| `ALLOWED_USER_OIDS` | Comma list of Entra object ids |
| `DEV_SITE_URL` / `PROD_SITE_URL` | `https://blackhole-dev.azurewebsites.net` / `https://jussiroine.com` |
| `COMMIT_AUTHOR_NAME` / `COMMIT_AUTHOR_EMAIL` | Optional, both or neither: `Jussi Roine` / `1768944+jussiroine@users.noreply.github.com` (public noreply address). Unset: GitHub attributes publish commits to the app |
| `COMMENTS_TABLES_URL` | Optional, even in production: the Table Storage endpoint of the comments tables (`Comments`, `Inbox`, `Guards`), e.g. `https://<account>.table.core.windows.net`, reached with the managed identity. Unset (or empty): every `/api/comments` route answers 503 `comments-not-configured` and the page says comments aren't set up yet, so the editor can deploy before the comments infrastructure exists |
| `SCM_DO_BUILD_DURING_DEPLOYMENT` | `false` (CI ships a prebuilt zip) |
| `WEBSITE_RUN_FROM_PACKAGE` | `1`: the zip is mounted read-only, so the server must never write under its own directory |
| `MICROSOFT_PROVIDER_AUTHENTICATION_SECRET` | Key Vault reference to `easyauth-client-secret` (read by Easy Auth, not by the app) |

Dev only (`.env.local`, git-ignored): `DEV_USER_OID`, `DEV_USER_NAME`, `GITHUB_TOKEN`; optional `KEY_VAULT_URL`, and `DEV_AZURE_STORAGE=1` to use the real storage containers with your `az login` identity. Without it, drafts and images live in memory and images are served from `/api/dev-images/*`. Comments use Table Storage in dev only with `DEV_AZURE_STORAGE=1` and `COMMENTS_TABLES_URL` both set; otherwise a memory store seeded with sample comments (`seedDemoComments`), so `/comments` works without GitHub or Azure.

When you run the dev server against the real repo, never publish from it unless you mean to: `POST /api/publish` commits to `GITHUB_BRANCH` and dispatches the deploy workflow.

### Key Vault secret names

| Secret | Written by |
|---|---|
| `easyauth-client-secret` | `infra/deploy.sh` (client secret of the `black-editor-auth` app) |
| `github-app-id`, `github-app-slug`, `github-app-private-key`, `github-app-client-id`, `github-app-client-secret`, `github-app-webhook-secret` | The `/setup/github-app` manifest flow |
| `setup-cookie-key` | The server (signs the setup flow's state cookie) |

The names live in `server/secrets.ts` (`SECRET`). The web app identity has *Key Vault Secrets Officer*.

## Security rules

- **No secrets in the repo, in app settings or in logs.** No connection strings, no storage keys, no personal access tokens in production. Use the managed identity (`DefaultAzureCredential`) for Storage and Key Vault, and the GitHub App for GitHub. App settings may hold a Key Vault reference, never a value.
- **Every route except `GET /api/health` is authenticated.** Easy Auth enforces it (`excludedPaths: ['/api/health']`), and `server/auth.ts` also checks `X-MS-CLIENT-PRINCIPAL-ID` against `ALLOWED_USER_OIDS`. If you add an unauthenticated route (a GitHub webhook, say), add it to both `excludedPaths` in `infra/modules/app.bicep` and `PUBLIC_PATHS` in `server/auth.ts`, and authenticate it some other way (a webhook signature, for example).
- Mutating requests require the CSRF header from `shared/api.ts` and a same-origin request.
- Error messages and config validation name the setting, never its value.
- Image uploads (phase 3): raster formats only (no SVG), with EXIF and GPS stripped.
- File attachments (`server/files.ts`) are public in the images container under `files/`. Only extensions in `ATTACHMENT_EXTENSIONS` (`shared/api.ts`), each with a content check in `ATTACHMENT_KINDS`. Never add HTML, SVG, JavaScript or executables, and never take the content type from the client. Text formats are served as `text/plain` (JSON and CSV as `application/json` and `text/csv`).

## Deployment

- **CI/CD:** a push to `master`, or a manual dispatch from any branch, runs `.github/workflows/deploy.yml`: build, typecheck, test, prune to production deps, then zip `dist node_modules package.json`, `az webapp deploy --type zip --track-status false`, and a health check that waits until `/api/health` reports this commit (`dist/build.json`). It logs in to Azure with OIDC (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` secrets; the `production` environment). The deploy identity is `github-black-editor-deploy`, with *Website Contributor* on the web app only.
- **Infra:** `infra/deploy.sh` (idempotent, needs `az login`) with the flags `--bind-domain`, `--restrict-cloudflare`, `--unrestrict` and `--kv-suffix`. Don't run it, or any state-changing `az` or `gh` command, unless the user asks.
- **Domain:** `editor.jussiroine.com` is a Cloudflare CNAME to `black-editor.azurewebsites.net` (proxied, Full strict), served by an App Service managed certificate. The web app only accepts Cloudflare IPs once `--restrict-cloudflare` has run; the Cloudflare ranges are a parameter default in `infra/main.bicep`.
- **Comments API:** `infra/deploy.sh --comments` (then `--comments-bind-domain`, `--comments-restrict-cloudflare`, `--comments-unrestrict`; all sticky) deploys `infra/modules/comments.bicep` (`deployComments`, off by default) and generates `comments-ip-hash-key`. CI's `deploy-comments` job runs only when the repo variable `COMMENTS_FUNCTION_APP` is set: `Azure/functions-action@v1` with the prebuilt package, then a wait for this commit on `/v1/health` (`COMMENTS_HEALTH_URL` overrides `https://comments.jussiroine.com/v1/health`). The Function's certificate is site-scoped (Flex Consumption), added in the portal; `deploy.sh` reads its thumbprint so re-runs keep the SNI binding.
- ARM API versions in Bicep must be ones the Bicep CLI has types for (no `BCP081` warnings).

## Updating the site submodule

The editor pins `jussiroine/blackhole` at a commit. After a schema, helper or style change lands on blackhole `master`:

```bash
git submodule update --remote vendor/blackhole

`jussiroine/blackhole` is **private**. CI checks out the pinned submodule commit with a read-only deploy key: the private half is the repo secret `BLACKHOLE_DEPLOY_KEY`, and the public half is the deploy key "black-editor CI (read-only)" on blackhole. Local clones need your own GitHub access.
npm run typecheck && npm test && npm run build
git add vendor/blackhole
git commit -m "Bump vendor/blackhole"
```

Don't edit files under `vendor/blackhole` in this repo; the change would be lost on the next update.

## Conventions

- TypeScript strict, ES modules, `@shared`/`@vendor` aliases rather than long relative paths.
- Tests sit beside the code as `*.test.ts` (Vitest, Node environment).
- Keep the server stateless apart from caches: drafts go to the `editor-drafts` container, secrets to Key Vault.
- Markdown is the source of truth. Never re-serialise a whole note or its front matter. Patch the front matter with the `yaml` Document API so only the changed key's line differs.
