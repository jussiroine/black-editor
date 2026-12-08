#!/usr/bin/env bash
# Provision or update Black Editor's Azure and Entra resources.
#
# Idempotent: safe to re-run. Run it after `az login` as a user who can create
# app registrations and assign roles in the subscription (Owner, or
# Contributor + User Access Administrator).
#
# Usage:
#   infra/deploy.sh                          # first run: infra, auth, deploy identity
#   infra/deploy.sh --bind-domain            # after the Cloudflare DNS records exist (grey cloud)
#   infra/deploy.sh --restrict-cloudflare    # after the CNAME is proxied (orange cloud)
#
# Options:
#   --bind-domain          Bind editor.jussiroine.com and issue the managed certificate.
#   --restrict-cloudflare  Allow only Cloudflare IP ranges to reach the web app.
#   --unrestrict           Remove the Cloudflare-only access restriction.
#   --kv-suffix <s>        Key Vault name suffix (kv-black-editor-<s>). Default: the
#                          existing vault's suffix, else derived from the subscription id.
#   -h, --help             Show this help.
#
# The site branch (app setting GITHUB_BRANCH) is kept as it is; set the
# environment variable GITHUB_BRANCH to change it. A new app gets master.
# Domain binding and the Cloudflare restriction are sticky: once in place,
# re-runs keep them even without the flag.
#
# Environment overrides: ALLOWED_USER_OIDS (comma list, default: you).
set -euo pipefail

SUBSCRIPTION_ID="bd7739f4-dcb8-42c7-8b0a-95c5a91f1716"
TENANT_ID="59324443-539e-47f2-8322-d315d3ca05b6"
STORAGE_ACCOUNT="jussiroineimg"
DEFAULT_LOCATION="swedencentral"
RG="black-editor"
APP="black-editor"
DOMAIN="editor.jussiroine.com"
AUTH_APP_NAME="black-editor-auth"
DEPLOY_APP_NAME="github-black-editor-deploy"
GH_REPO="jussiroine/black-editor"
GH_ENVIRONMENT="production"
EASYAUTH_SECRET_NAME="easyauth-client-secret"
DEFAULT_APP_ROLE_ID="00000000-0000-0000-0000-000000000000"
GRAPH_APP_ID="00000003-0000-0000-c000-000000000000"
GRAPH_USER_READ_ID="e1fe6dd8-ba31-4d61-89e7-88639da4683d"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$SCRIPT_DIR/main.bicep"

BIND_DOMAIN=""
RESTRICT=""
KV_SUFFIX=""

usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bind-domain) BIND_DOMAIN=true ;;
    --restrict-cloudflare) RESTRICT=true ;;
    --unrestrict) RESTRICT=false ;;
    --kv-suffix) KV_SUFFIX="${2:?--kv-suffix needs a value}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

step() { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '    WARNING: %s\n' "$*" >&2; }

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
chmod 700 "$TMP_DIR"

# ---------------------------------------------------------------------------
step "Checking Azure CLI login"
az account set --subscription "$SUBSCRIPTION_ID"
CURRENT_TENANT="$(az account show --query tenantId -o tsv)"
if [[ "$CURRENT_TENANT" != "$TENANT_ID" ]]; then
  echo "Signed in to tenant $CURRENT_TENANT, expected $TENANT_ID. Run: az login --tenant $TENANT_ID" >&2
  exit 1
fi
info "Subscription $SUBSCRIPTION_ID, tenant $TENANT_ID"

# ---------------------------------------------------------------------------
step "(a) Looking up storage account $STORAGE_ACCOUNT"
STORAGE_ID="$(az resource list --name "$STORAGE_ACCOUNT" \
  --resource-type Microsoft.Storage/storageAccounts --query "[0].id" -o tsv)"
STORAGE_RG=""
STORAGE_LOCATION=""
if [[ -n "$STORAGE_ID" ]]; then
  STORAGE_RG="$(az resource show --ids "$STORAGE_ID" --query resourceGroup -o tsv)"
  STORAGE_LOCATION="$(az resource show --ids "$STORAGE_ID" --query location -o tsv)"
fi
if [[ -z "${STORAGE_RG:-}" ]]; then
  echo "Storage account $STORAGE_ACCOUNT not found in subscription $SUBSCRIPTION_ID" >&2
  exit 1
fi
LOCATION="${STORAGE_LOCATION:-$DEFAULT_LOCATION}"
info "Resource group $STORAGE_RG, region $LOCATION"

# ---------------------------------------------------------------------------
step "(b) Entra app registration $AUTH_APP_NAME (Easy Auth sign-in)"
REDIRECT_URIS=(
  "https://$DOMAIN/.auth/login/aad/callback"
  "https://$APP.azurewebsites.net/.auth/login/aad/callback"
)
AUTH_APP_ID="$(az ad app list --display-name "$AUTH_APP_NAME" --query "[0].appId" -o tsv)"
if [[ -z "$AUTH_APP_ID" ]]; then
  info "Creating app registration"
  AUTH_APP_ID="$(az ad app create --display-name "$AUTH_APP_NAME" \
    --sign-in-audience AzureADMyOrg \
    --web-redirect-uris "${REDIRECT_URIS[@]}" \
    --enable-id-token-issuance true \
    --query appId -o tsv)"
else
  info "Found app registration $AUTH_APP_ID; updating redirect URIs"
  az ad app update --id "$AUTH_APP_ID" \
    --sign-in-audience AzureADMyOrg \
    --web-redirect-uris "${REDIRECT_URIS[@]}" \
    --enable-id-token-issuance true
fi
az ad app update --id "$AUTH_APP_ID" --identifier-uris "api://$AUTH_APP_ID"
info "Client id: $AUTH_APP_ID"

# Delegated User.Read, so sign-in doesn't need a per-user consent prompt.
if [[ "$(az ad app show --id "$AUTH_APP_ID" \
  --query "length(requiredResourceAccess[?resourceAppId=='$GRAPH_APP_ID'].resourceAccess[] | [?id=='$GRAPH_USER_READ_ID'])" -o tsv)" == "0" ]]; then
  info "Adding Microsoft Graph User.Read (delegated)"
  az ad app permission add --id "$AUTH_APP_ID" --api "$GRAPH_APP_ID" \
    --api-permissions "$GRAPH_USER_READ_ID=Scope" --only-show-errors
fi

AUTH_SP_ID="$(az ad sp list --filter "appId eq '$AUTH_APP_ID'" --query "[0].id" -o tsv)"
if [[ -z "$AUTH_SP_ID" ]]; then
  info "Creating service principal"
  AUTH_SP_ID="$(az ad sp create --id "$AUTH_APP_ID" --query id -o tsv)"
fi
info "Requiring user assignment on the enterprise app"
az ad sp update --id "$AUTH_SP_ID" --set appRoleAssignmentRequired=true

if [[ "$(az ad app permission list-grants --id "$AUTH_APP_ID" \
    --query "length([?consentType=='AllPrincipals'])" -o tsv)" == "0" ]]; then
  info "Granting tenant-wide consent for openid profile email offline_access User.Read"
  az ad app permission grant --id "$AUTH_APP_ID" --api "$GRAPH_APP_ID" \
    --scope "openid profile email offline_access User.Read" -o none --only-show-errors \
    || warn "Consent grant failed; you will see a consent prompt at first sign-in."
else
  info "Tenant-wide consent already granted"
fi

# ---------------------------------------------------------------------------
step "(c) Signed-in user"
USER_OID="$(az ad signed-in-user show --query id -o tsv)"
USER_UPN="$(az ad signed-in-user show --query userPrincipalName -o tsv)"
ALLOWED_USER_OIDS="${ALLOWED_USER_OIDS:-$USER_OID}"
info "$USER_UPN ($USER_OID)"
info "ALLOWED_USER_OIDS=$ALLOWED_USER_OIDS"

ASSIGNED="$(az rest --method GET \
  --url "https://graph.microsoft.com/v1.0/servicePrincipals/$AUTH_SP_ID/appRoleAssignedTo" \
  --query "length(value[?principalId=='$USER_OID'])" -o tsv)"
if [[ "$ASSIGNED" == "0" ]]; then
  info "Assigning $USER_UPN to $AUTH_APP_NAME"
  cat > "$TMP_DIR/assignment.json" <<EOF
{ "principalId": "$USER_OID", "resourceId": "$AUTH_SP_ID", "appRoleId": "$DEFAULT_APP_ROLE_ID" }
EOF
  az rest --method POST \
    --url "https://graph.microsoft.com/v1.0/servicePrincipals/$AUTH_SP_ID/appRoleAssignedTo" \
    --headers Content-Type=application/json --body "@$TMP_DIR/assignment.json" -o none
else
  info "$USER_UPN is already assigned to $AUTH_APP_NAME"
fi

# ---------------------------------------------------------------------------
step "(d) Bicep deployment"
RG_EXISTS="$(az group exists --name "$RG")"
EXISTING_KV=""
if [[ "$RG_EXISTS" == "true" ]]; then
  EXISTING_KV="$(az keyvault list --resource-group "$RG" \
    --query "[?starts_with(name, 'kv-black-editor-')].name | [0]" -o tsv)"
fi
if [[ -z "$KV_SUFFIX" ]]; then
  if [[ -n "$EXISTING_KV" ]]; then
    KV_SUFFIX="${EXISTING_KV#kv-black-editor-}"
  else
    KV_SUFFIX="$(printf '%s' "$SUBSCRIPTION_ID/$RG" | sha256sum | cut -c1-4)"
  fi
fi
KV_NAME="kv-black-editor-$KV_SUFFIX"
if [[ -n "$EXISTING_KV" && "$EXISTING_KV" != "$KV_NAME" ]]; then
  warn "Resource group already has vault $EXISTING_KV; deploying $KV_NAME as well."
fi
if [[ "$EXISTING_KV" != "$KV_NAME" ]]; then
  AVAILABLE="$(az rest --method POST \
    --url "https://management.azure.com/subscriptions/$SUBSCRIPTION_ID/providers/Microsoft.KeyVault/checkNameAvailability?api-version=2024-11-01" \
    --body "{\"name\": \"$KV_NAME\", \"type\": \"Microsoft.KeyVault/vaults\"}" \
    --query nameAvailable -o tsv)"
  if [[ "$AVAILABLE" != "true" ]]; then
    echo "Key Vault name $KV_NAME is taken (or soft-deleted). Re-run with --kv-suffix <other>." >&2
    exit 1
  fi
fi
info "Key Vault $KV_NAME"

# Sticky state: keep the domain binding and access restriction once applied.
CERT_THUMBPRINT=""
if [[ "$RG_EXISTS" == "true" ]] && az webapp show -g "$RG" -n "$APP" -o none 2>/dev/null; then
  if [[ -z "$BIND_DOMAIN" ]] && [[ -n "$(az webapp config hostname list -g "$RG" --webapp-name "$APP" \
      --query "[?ends_with(name, '$DOMAIN')].name | [0]" -o tsv)" ]]; then
    BIND_DOMAIN=true
    info "$DOMAIN is already bound; keeping it"
  fi
  if [[ -z "$RESTRICT" ]] && [[ "$(az webapp config show -g "$RG" -n "$APP" \
      --query ipSecurityRestrictionsDefaultAction -o tsv)" == "Deny" ]]; then
    RESTRICT=true
    info "Cloudflare-only access restriction is on; keeping it (use --unrestrict to remove)"
  fi
  if [[ -z "${GITHUB_BRANCH:-}" ]]; then
    GITHUB_BRANCH="$(az webapp config appsettings list -g "$RG" -n "$APP" \
      --query "[?name=='GITHUB_BRANCH'].value | [0]" -o tsv)"
    if [[ -n "$GITHUB_BRANCH" ]]; then
      info "Keeping site branch $GITHUB_BRANCH (set GITHUB_BRANCH=<branch> to change it)"
    fi
  fi
  CERT_THUMBPRINT="$(az webapp config ssl list -g "$RG" \
    --query "[?canonicalName=='$DOMAIN' || subjectName=='$DOMAIN'].thumbprint | [0]" -o tsv)"
fi
BIND_DOMAIN="${BIND_DOMAIN:-false}"
RESTRICT="${RESTRICT:-false}"
GITHUB_BRANCH="${GITHUB_BRANCH:-master}"
[[ "$BIND_DOMAIN" == "true" ]] || CERT_THUMBPRINT=""

if [[ "$BIND_DOMAIN" == "true" && -z "$CERT_THUMBPRINT" ]]; then
  info "Binding $DOMAIN and issuing a managed certificate. The Cloudflare CNAME must be DNS-only (grey)."
  if command -v dig >/dev/null; then
    CNAME_TARGET="$(dig +short CNAME "$DOMAIN" | head -n1)"
    if [[ "$CNAME_TARGET" != "$APP.azurewebsites.net." ]]; then
      warn "$DOMAIN CNAME resolves to '${CNAME_TARGET:-nothing}', not $APP.azurewebsites.net (still proxied, or not created yet). Certificate issuance will fail."
    fi
  fi
fi
if [[ "$RESTRICT" == "true" && "$BIND_DOMAIN" != "true" ]]; then
  warn "Restricting to Cloudflare without $DOMAIN bound leaves the app reachable only through a proxied CNAME that can't work yet."
fi
info "bindCustomDomain=$BIND_DOMAIN restrictToCloudflare=$RESTRICT certThumbprint=${CERT_THUMBPRINT:-none}"

DEPLOYMENT_NAME="black-editor-$(date -u +%Y%m%d%H%M%S)"
az deployment sub create \
  --name "$DEPLOYMENT_NAME" \
  --location "$LOCATION" \
  --template-file "$TEMPLATE" \
  --parameters \
    location="$LOCATION" \
    kvSuffix="$KV_SUFFIX" \
    storageAccountName="$STORAGE_ACCOUNT" \
    storageResourceGroup="$STORAGE_RG" \
    easyAuthClientId="$AUTH_APP_ID" \
    allowedUserOids="$ALLOWED_USER_OIDS" \
    deployerObjectId="$USER_OID" \
    customDomain="$DOMAIN" \
    bindCustomDomain="$BIND_DOMAIN" \
    customDomainCertThumbprint="$CERT_THUMBPRINT" \
    restrictToCloudflare="$RESTRICT" \
    githubBranch="$GITHUB_BRANCH" \
  -o none

output() {
  az deployment sub show --name "$DEPLOYMENT_NAME" --query "properties.outputs.$1.value" -o tsv
}
WEBAPP_ID="$(output webAppId)"
DEFAULT_HOST="$(output defaultHostName)"
VERIFICATION_ID="$(output customDomainVerificationId)"
KV_NAME="$(output keyVaultName)"
KV_URI="$(output keyVaultUri)"
PRINCIPAL_ID="$(output principalId)"
info "Web app $WEBAPP_ID"
info "Default host $DEFAULT_HOST"
info "Key Vault $KV_URI"
info "Managed identity principal $PRINCIPAL_ID"

# ---------------------------------------------------------------------------
step "(e) Easy Auth client secret in Key Vault ($EASYAUTH_SECRET_NAME)"
# The deployer's Key Vault Secrets Officer role was just assigned; RBAC can take
# a few minutes to reach the data plane.
for attempt in $(seq 1 30); do
  if az keyvault secret list --vault-name "$KV_NAME" -o none 2>/dev/null; then
    break
  fi
  if [[ "$attempt" == 30 ]]; then
    echo "No data-plane access to $KV_NAME after 5 minutes. Re-run the script later." >&2
    exit 1
  fi
  info "Waiting for Key Vault data-plane access ($attempt/30)..."
  sleep 10
done

if az keyvault secret show --vault-name "$KV_NAME" --name "$EASYAUTH_SECRET_NAME" -o none 2>/dev/null; then
  info "Secret exists; leaving it alone. To rotate: delete it (az keyvault secret delete) and re-run."
else
  info "Creating a 2-year client secret on $AUTH_APP_NAME"
  az ad app credential reset --id "$AUTH_APP_ID" --append --years 2 \
    --display-name "easyauth $(date -u +%Y-%m-%d)" \
    --query password -o tsv --only-show-errors > "$TMP_DIR/easyauth-secret"
  EXPIRES="$(date -u -d '+2 years' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+2y +%Y-%m-%dT%H:%M:%SZ)"
  # Strip the trailing newline from the CLI output before storing it.
  printf '%s' "$(cat "$TMP_DIR/easyauth-secret")" > "$TMP_DIR/easyauth-secret.trim"
  az keyvault secret set --vault-name "$KV_NAME" --name "$EASYAUTH_SECRET_NAME" \
    --file "$TMP_DIR/easyauth-secret.trim" --encoding utf-8 --expires "$EXPIRES" -o none
  rm -f "$TMP_DIR/easyauth-secret" "$TMP_DIR/easyauth-secret.trim"
  info "Stored; expires $EXPIRES"
fi

info "Refreshing Key Vault references on the web app"
az rest --method POST \
  --url "https://management.azure.com$WEBAPP_ID/config/configreferences/appsettings/refresh?api-version=2022-03-01" \
  -o none 2>/dev/null || warn "Refresh call failed; App Service re-resolves references within 24 h or on restart."
az webapp restart --ids "$WEBAPP_ID" -o none
info "Check the reference status with:"
info "  az rest --method GET --url 'https://management.azure.com$WEBAPP_ID/config/configreferences/appsettings/MICROSOFT_PROVIDER_AUTHENTICATION_SECRET?api-version=2022-03-01' --query properties.status"

# ---------------------------------------------------------------------------
step "(f) Entra app $DEPLOY_APP_NAME (GitHub Actions OIDC deploy)"
DEPLOY_APP_ID="$(az ad app list --display-name "$DEPLOY_APP_NAME" --query "[0].appId" -o tsv)"
if [[ -z "$DEPLOY_APP_ID" ]]; then
  info "Creating app registration"
  DEPLOY_APP_ID="$(az ad app create --display-name "$DEPLOY_APP_NAME" \
    --sign-in-audience AzureADMyOrg --query appId -o tsv)"
else
  info "Found app registration $DEPLOY_APP_ID"
fi
DEPLOY_SP_ID="$(az ad sp list --filter "appId eq '$DEPLOY_APP_ID'" --query "[0].id" -o tsv)"
if [[ -z "$DEPLOY_SP_ID" ]]; then
  info "Creating service principal"
  DEPLOY_SP_ID="$(az ad sp create --id "$DEPLOY_APP_ID" --query id -o tsv)"
fi

FIC_SUBJECT="repo:$GH_REPO:environment:$GH_ENVIRONMENT"
if [[ "$(az ad app federated-credential list --id "$DEPLOY_APP_ID" \
    --query "length([?subject=='$FIC_SUBJECT'])" -o tsv)" == "0" ]]; then
  info "Adding federated credential for $FIC_SUBJECT"
  cat > "$TMP_DIR/fic.json" <<EOF
{
  "name": "github-black-editor-env-$GH_ENVIRONMENT",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "$FIC_SUBJECT",
  "audiences": ["api://AzureADTokenExchange"],
  "description": "GitHub Actions deploy of $GH_REPO, environment $GH_ENVIRONMENT"
}
EOF
  az ad app federated-credential create --id "$DEPLOY_APP_ID" --parameters "@$TMP_DIR/fic.json" -o none
else
  info "Federated credential for $FIC_SUBJECT exists"
fi

if [[ "$(az role assignment list --assignee "$DEPLOY_SP_ID" --scope "$WEBAPP_ID" \
    --role "Website Contributor" --query "length(@)" -o tsv)" == "0" ]]; then
  info "Assigning Website Contributor on $APP"
  # Retry: a brand-new service principal can take a moment to replicate.
  for attempt in 1 2 3 4 5 6; do
    if az role assignment create --assignee-object-id "$DEPLOY_SP_ID" \
        --assignee-principal-type ServicePrincipal \
        --role "Website Contributor" --scope "$WEBAPP_ID" -o none; then
      break
    fi
    [[ "$attempt" == 6 ]] && { echo "Role assignment failed" >&2; exit 1; }
    sleep 10
  done
else
  info "Website Contributor on $APP already assigned"
fi

# ---------------------------------------------------------------------------
step "(g) Next steps"
cat <<EOF

GitHub ($GH_REPO, environment "$GH_ENVIRONMENT"). Set these as environment or repo secrets:
  AZURE_CLIENT_ID=$DEPLOY_APP_ID
  AZURE_TENANT_ID=$TENANT_ID
  AZURE_SUBSCRIPTION_ID=$SUBSCRIPTION_ID
For example:
  gh api -X PUT repos/$GH_REPO/environments/$GH_ENVIRONMENT
  gh secret set AZURE_CLIENT_ID       --repo $GH_REPO --env $GH_ENVIRONMENT --body $DEPLOY_APP_ID
  gh secret set AZURE_TENANT_ID       --repo $GH_REPO --env $GH_ENVIRONMENT --body $TENANT_ID
  gh secret set AZURE_SUBSCRIPTION_ID --repo $GH_REPO --env $GH_ENVIRONMENT --body $SUBSCRIPTION_ID
Until $DOMAIN serves the app, point the workflow's health check at the default host:
  gh variable set HEALTH_URL --repo $GH_REPO --body https://$DEFAULT_HOST/api/health

Cloudflare DNS (zone jussiroine.com):
  TXT    asuid.editor   $VERIFICATION_ID
  CNAME  editor         $APP.azurewebsites.net     (DNS only / grey cloud for now)

Then:
  1. infra/deploy.sh --bind-domain          (issues and binds the managed certificate)
  2. In Cloudflare: switch the CNAME to Proxied (orange), SSL/TLS mode Full (strict).
  3. infra/deploy.sh --restrict-cloudflare  (blocks direct *.azurewebsites.net access)
  4. gh variable delete HEALTH_URL --repo $GH_REPO   (the workflow defaults to https://$DOMAIN/api/health)
  5. Open https://$DOMAIN/setup/github-app to create the GitHub App (secrets go to $KV_NAME).

Current state: bindCustomDomain=$BIND_DOMAIN restrictToCloudflare=$RESTRICT
EOF
