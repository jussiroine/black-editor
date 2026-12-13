// Black Editor (web): Azure infrastructure.
//
// Deploy with infra/deploy.sh, which looks up the storage account, creates the
// Entra app registrations and passes the parameters below. Run by hand:
//
//   az deployment sub create -l swedencentral -f infra/main.bicep -p \
//     location=swedencentral kvSuffix=abcd storageResourceGroup=blackhole-prod \
//     easyAuthClientId=<appId> allowedUserOids=<oid> deployerObjectId=<oid>
//
// The deployment is incremental and safe to re-run.
targetScope = 'subscription'

@description('Region for every new resource. Use the region of the jussiroineimg storage account.')
param location string

@description('Suffix that makes the Key Vault name globally unique: kv-black-editor-<suffix>.')
@minLength(3)
@maxLength(8)
param kvSuffix string

@description('Existing storage account that holds the public img container.')
param storageAccountName string = 'jussiroineimg'

@description('Resource group of the existing storage account.')
param storageResourceGroup string

@description('Application (client) id of the Entra app registration black-editor-auth, used by Easy Auth.')
param easyAuthClientId string

@description('Comma-separated Entra object ids allowed to use the editor (the server checks X-MS-CLIENT-PRINCIPAL-ID).')
param allowedUserOids string

@description('Object id of the user running the deployment. It gets Key Vault Secrets Officer, so deploy.sh can write easyauth-client-secret. Leave empty to skip.')
param deployerObjectId string = ''

@description('Custom domain served through Cloudflare.')
param customDomain string = 'editor.jussiroine.com'

@description('Bind the custom domain and issue an App Service managed certificate. DNS (TXT asuid.<sub> and a DNS-only CNAME) must exist first.')
param bindCustomDomain bool = false

@description('Thumbprint of the managed certificate once it exists. deploy.sh looks it up; when set, the binding goes straight to SNI and no certificate is re-created.')
param customDomainCertThumbprint string = ''

@description('Allow only Cloudflare IP ranges to reach the web app (SCM stays open for Entra-authenticated deploys). Turn on after the CNAME is proxied.')
param restrictToCloudflare bool = false

// Cloudflare edge ranges, from https://www.cloudflare.com/ips-v4 and
// https://www.cloudflare.com/ips-v6, fetched 2026-12-08. Cloudflare rarely
// changes them, but refresh this list before turning on restrictToCloudflare
// and re-check it once in a while.
@description('Cloudflare IPv4 and IPv6 ranges allowed when restrictToCloudflare is true.')
param cloudflareIpRanges array = [
  '173.245.48.0/20'
  '103.21.244.0/22'
  '103.22.200.0/22'
  '103.31.4.0/22'
  '141.101.64.0/18'
  '108.162.192.0/18'
  '190.93.240.0/20'
  '188.114.96.0/20'
  '197.234.240.0/22'
  '198.41.128.0/17'
  '162.158.0.0/15'
  '104.16.0.0/13'
  '104.24.0.0/14'
  '172.64.0.0/13'
  '131.0.72.0/22'
  '2400:cb00::/32'
  '2606:4700::/32'
  '2803:f800::/32'
  '2405:b500::/32'
  '2405:8100::/32'
  '2a06:98c0::/29'
  '2c0f:f248::/32'
]

@description('Site repository the editor publishes to.')
param githubRepo string = 'jussiroine/blackhole'

@description('Publish branch of the site repository.')
param githubBranch string = 'master'

@description('Deploy workflow file in the site repository.')
param deployWorkflow string = 'deploy-azure-webapp.yml'

@description('Dev (preview) site URL.')
param devSiteUrl string = 'https://blackhole-dev.azurewebsites.net'

@description('Production site URL.')
param prodSiteUrl string = 'https://jussiroine.com'

@description('Author and committer of notes the editor publishes. Empty name and email: GitHub attributes commits to the GitHub App.')
param commitAuthorName string = 'Jussi Roine'

@description('Commit author email: the account\'s public GitHub noreply address.')
param commitAuthorEmail string = '1768944+jussiroine@users.noreply.github.com'

// ---- Comments API (comments-api/, infra/modules/comments.bicep) ----------------

@description('Deploy the public comments API (Flex Consumption Function, its storage account and tables). Off: nothing comments-related is created and the editor\'s COMMENTS_TABLES_URL is empty.')
param deployComments bool = false

@description('Storage account for the comments tables and the Function package. Globally unique, 3-24 lower-case letters and digits.')
@minLength(3)
@maxLength(24)
param commentsStorageAccountName string = 'stcomments${kvSuffix}'

@description('Name of the comments Function App (its default host is <name>.azurewebsites.net).')
param commentsFunctionAppName string = 'black-editor-comments'

@description('Custom domain of the comments API, served through Cloudflare.')
param commentsCustomDomain string = 'comments.jussiroine.com'

@description('Bind commentsCustomDomain to the Function App. DNS (TXT asuid.comments and a DNS-only CNAME) must exist first.')
param commentsBindCustomDomain bool = false

@description('Thumbprint of the Function App\'s site-scoped certificate for commentsCustomDomain, once it exists. deploy.sh looks it up.')
param commentsCertThumbprint string = ''

@description('Allow only Cloudflare IP ranges to reach the comments Function (SCM stays open for Entra-authenticated deploys). Turn on after the CNAME is proxied.')
param commentsRestrictToCloudflare bool = false

@description('Host names the Turnstile widget may run on (siteverify hostname check).')
param commentsAllowedHostnames array = [
  'jussiroine.com'
  'blackhole-dev.azurewebsites.net'
]

var resourceGroupName = 'black-editor'
var webAppName = 'black-editor'
var imagesContainer = 'img'
var draftsContainer = 'editor-drafts'
// Known before either module runs, so the editor's setting doesn't wait on (or cycle with) the comments module.
var commentsTablesUrl = deployComments ? 'https://${commentsStorageAccountName}.table.${environment().suffixes.storage}' : ''

resource rg 'Microsoft.Resources/resourceGroups@2025-04-01' = {
  name: resourceGroupName
  location: location
}

module app 'modules/app.bicep' = {
  name: 'black-editor-app'
  scope: rg
  params: {
    location: location
    webAppName: webAppName
    planName: 'asp-black-editor'
    keyVaultName: 'kv-black-editor-${kvSuffix}'
    easyAuthClientId: easyAuthClientId
    allowedUserOids: allowedUserOids
    deployerObjectId: deployerObjectId
    customDomain: customDomain
    bindCustomDomain: bindCustomDomain
    customDomainCertThumbprint: customDomainCertThumbprint
    restrictToCloudflare: restrictToCloudflare
    cloudflareIpRanges: cloudflareIpRanges
    storageAccountUrl: 'https://${storageAccountName}.blob.${environment().suffixes.storage}'
    imagesContainer: imagesContainer
    draftsContainer: draftsContainer
    githubRepo: githubRepo
    githubBranch: githubBranch
    deployWorkflow: deployWorkflow
    devSiteUrl: devSiteUrl
    prodSiteUrl: prodSiteUrl
    commitAuthorName: commitAuthorName
    commitAuthorEmail: commitAuthorEmail
    commentsTablesUrl: commentsTablesUrl
  }
}

module comments 'modules/comments.bicep' = if (deployComments) {
  name: 'black-editor-comments'
  scope: rg
  params: {
    location: location
    storageAccountName: commentsStorageAccountName
    functionAppName: commentsFunctionAppName
    planName: 'asp-black-editor-comments'
    appInsightsName: 'appi-black-editor-comments'
    logAnalyticsName: 'log-black-editor-comments'
    keyVaultName: app.outputs.keyVaultName
    editorPrincipalId: app.outputs.principalId
    siteOrigins: [
      prodSiteUrl
      devSiteUrl
    ]
    allowedHostnames: commentsAllowedHostnames
    customDomain: commentsCustomDomain
    bindCustomDomain: commentsBindCustomDomain
    customDomainCertThumbprint: commentsCertThumbprint
    restrictToCloudflare: commentsRestrictToCloudflare
    cloudflareIpRanges: cloudflareIpRanges
  }
}

module storage 'modules/storage.bicep' = {
  name: 'black-editor-storage'
  scope: resourceGroup(storageResourceGroup)
  params: {
    storageAccountName: storageAccountName
    imagesContainer: imagesContainer
    draftsContainer: draftsContainer
    principalId: app.outputs.principalId
    webAppId: app.outputs.webAppId
  }
}

output resourceGroupName string = rg.name
output webAppName string = app.outputs.webAppName
output webAppId string = app.outputs.webAppId
output defaultHostName string = app.outputs.defaultHostName
output customDomainVerificationId string = app.outputs.customDomainVerificationId
output keyVaultName string = app.outputs.keyVaultName
output keyVaultUri string = app.outputs.keyVaultUri
output principalId string = app.outputs.principalId
output commentsFunctionAppName string = deployComments ? comments!.outputs.functionAppName : ''
output commentsFunctionAppId string = deployComments ? comments!.outputs.functionAppId : ''
output commentsDefaultHostName string = deployComments ? comments!.outputs.defaultHostName : ''
output commentsCustomDomainVerificationId string = deployComments ? comments!.outputs.customDomainVerificationId : ''
output commentsStorageAccountName string = deployComments ? comments!.outputs.storageAccountName : ''
output commentsTablesUrl string = commentsTablesUrl
