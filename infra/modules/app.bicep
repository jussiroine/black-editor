// App Service plan, web app (Easy Auth, app settings, access restrictions,
// custom domain) and Key Vault, all in resource group black-editor.

param location string
param webAppName string
param planName string
param keyVaultName string
param easyAuthClientId string
param allowedUserOids string
param deployerObjectId string
param customDomain string
param bindCustomDomain bool
param customDomainCertThumbprint string
param restrictToCloudflare bool
param cloudflareIpRanges array
param storageAccountUrl string
param imagesContainer string
param draftsContainer string
param githubRepo string
param githubBranch string
param deployWorkflow string
param devSiteUrl string
param prodSiteUrl string
@description('Commit author for publishes; leave both empty to let GitHub attribute commits to the app.')
param commitAuthorName string
param commitAuthorEmail string
@description('Table endpoint of the comments storage account (https://<account>.table.core.windows.net); empty when comments aren\'t deployed.')
param commentsTablesUrl string = ''

var tenantId = tenant().tenantId

// Built-in role definition ids.
var keyVaultSecretsOfficer = 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'

// Easy Auth reads its Entra client secret from this app setting, which is a
// Key Vault reference. deploy.sh writes the secret after the first deployment;
// until then the reference shows as unresolved and sign-in fails.
var easyAuthSecretSetting = 'MICROSOFT_PROVIDER_AUTHENTICATION_SECRET'
var easyAuthSecretName = 'easyauth-client-secret'
var keyVaultUri = 'https://${keyVaultName}${environment().suffixes.keyvaultDns}/'

// Set together or not at all (the server refuses one without the other).
var commitAuthorSettings = empty(commitAuthorName) || empty(commitAuthorEmail)
  ? []
  : [
      { name: 'COMMIT_AUTHOR_NAME', value: commitAuthorName }
      { name: 'COMMIT_AUTHOR_EMAIL', value: commitAuthorEmail }
    ]

var cloudflareRules = [
  for (cidr, i) in cloudflareIpRanges: {
    name: 'cloudflare-${i}'
    description: 'Cloudflare edge range'
    action: 'Allow'
    priority: 100 + i
    tag: 'Default'
    ipAddress: cidr
  }
]

resource plan 'Microsoft.Web/serverfarms@2025-03-01' = {
  name: planName
  location: location
  kind: 'linux'
  sku: {
    name: 'B1'
    tier: 'Basic'
    capacity: 1
  }
  properties: {
    reserved: true
  }
}

resource site 'Microsoft.Web/sites@2025-03-01' = {
  name: webAppName
  location: location
  kind: 'app,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    clientAffinityEnabled: false
    publicNetworkAccess: 'Enabled'
    keyVaultReferenceIdentity: 'SystemAssigned'
    siteConfig: {
      linuxFxVersion: 'NODE|24-lts'
      appCommandLine: 'node dist/server/index.js'
      alwaysOn: true
      http20Enabled: true
      minTlsVersion: '1.2'
      scmMinTlsVersion: '1.2'
      ftpsState: 'Disabled'
      healthCheckPath: '/api/health'
      // Direct *.azurewebsites.net traffic is limited to Cloudflare when
      // restrictToCloudflare is on. The SCM (Kudu) site keeps its own, open
      // rule set: deploys reach it with an Entra token, basic auth is off.
      ipSecurityRestrictions: restrictToCloudflare ? cloudflareRules : []
      ipSecurityRestrictionsDefaultAction: restrictToCloudflare ? 'Deny' : 'Allow'
      scmIpSecurityRestrictionsUseMain: false
      scmIpSecurityRestrictionsDefaultAction: 'Allow'
      appSettings: concat([
        { name: 'NODE_ENV', value: 'production' }
        { name: 'PUBLIC_BASE_URL', value: 'https://${customDomain}' }
        { name: 'KEY_VAULT_URL', value: keyVaultUri }
        { name: 'GITHUB_REPO', value: githubRepo }
        { name: 'GITHUB_BRANCH', value: githubBranch }
        { name: 'DEPLOY_WORKFLOW', value: deployWorkflow }
        { name: 'STORAGE_ACCOUNT_URL', value: storageAccountUrl }
        { name: 'IMAGES_CONTAINER', value: imagesContainer }
        { name: 'DRAFTS_CONTAINER', value: draftsContainer }
        { name: 'ALLOWED_USER_OIDS', value: allowedUserOids }
        { name: 'DEV_SITE_URL', value: devSiteUrl }
        { name: 'PROD_SITE_URL', value: prodSiteUrl }
        // Comment moderation (server/comments.ts); the identity's table role is in comments.bicep.
        { name: 'COMMENTS_TABLES_URL', value: commentsTablesUrl }
        // CI uploads a prebuilt zip (dist + production node_modules): no Oryx build.
        { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'false' }
        // Mount the uploaded zip read-only instead of extracting it. Without this,
        // Kudu repacks node_modules on every deploy, which on B1 storage can outlast
        // the deploy gateway (HTTP 502) and the 10-minute start-up window.
        { name: 'WEBSITE_RUN_FROM_PACKAGE', value: '1' }
        {
          name: easyAuthSecretSetting
          value: '@Microsoft.KeyVault(SecretUri=${keyVaultUri}secrets/${easyAuthSecretName})'
        }
      ], commitAuthorSettings)
    }
  }
}

// No FTP or Kudu basic-auth publishing: deploys use Entra (OIDC) only.
resource ftpPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2025-03-01' = {
  parent: site
  name: 'ftp'
  properties: {
    allow: false
  }
}

resource scmPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2025-03-01' = {
  parent: site
  name: 'scm'
  properties: {
    allow: false
  }
}

// App Service Authentication (Easy Auth) with Entra ID. Assignment required on
// the black-editor-auth enterprise app limits sign-in to assigned users; the
// server also checks ALLOWED_USER_OIDS.
resource authSettings 'Microsoft.Web/sites/config@2025-03-01' = {
  parent: site
  name: 'authsettingsV2'
  properties: {
    platform: {
      enabled: true
      runtimeVersion: '~1'
    }
    globalValidation: {
      requireAuthentication: true
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureActiveDirectory'
      excludedPaths: [
        '/api/health'
      ]
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          clientId: easyAuthClientId
          clientSecretSettingName: easyAuthSecretSetting
          openIdIssuer: 'https://sts.windows.net/${tenantId}/v2.0'
        }
        validation: {
          allowedAudiences: [
            'api://${easyAuthClientId}'
          ]
        }
      }
    }
    login: {
      tokenStore: {
        enabled: true
      }
      preserveUrlFragmentsForLogins: true
    }
    httpSettings: {
      requireHttps: true
      // Trust X-Forwarded-Host / X-Forwarded-Proto from Cloudflare so redirects
      // and callback URLs use editor.jussiroine.com.
      forwardProxy: {
        convention: 'Standard'
      }
    }
  }
}

resource keyVault 'Microsoft.KeyVault/vaults@2026-05-15' = {
  name: keyVaultName
  location: location
  properties: {
    tenantId: tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    // Purge protection stays off (personal vault). ARM rejects an explicit
    // `false`, so the property is omitted. Once turned on it can't be undone.
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      defaultAction: 'Allow'
      bypass: 'AzureServices'
    }
  }
}

// The web app reads the Easy Auth secret and reads/writes the GitHub App
// secrets (the /setup/github-app flow stores them), so it needs Officer, not User.
resource kvAppRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, site.id, keyVaultSecretsOfficer)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsOfficer)
    principalId: site.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// The deployer writes easyauth-client-secret from deploy.sh.
resource kvDeployerRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(deployerObjectId)) {
  name: guid(keyVault.id, deployerObjectId, keyVaultSecretsOfficer)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsOfficer)
    principalId: deployerObjectId
    principalType: 'User'
  }
}

// ---- Custom domain ---------------------------------------------------------
// First run with bindCustomDomain (no thumbprint yet):
//   1. bind the host name with SSL disabled (needs TXT asuid.<sub> + CNAME),
//   2. create the free App Service managed certificate (the CNAME must be
//      DNS-only/grey in Cloudflare so the CNAME check sees azurewebsites.net),
//   3. re-bind with SNI in a nested module (one file can't declare it twice).
// Later runs pass customDomainCertThumbprint, so the binding goes straight to
// SNI and the certificate isn't touched (re-validating it behind the
// Cloudflare proxy would fail).
var certExists = !empty(customDomainCertThumbprint)

resource hostBinding 'Microsoft.Web/sites/hostNameBindings@2025-03-01' = if (bindCustomDomain) {
  parent: site
  name: customDomain
  properties: {
    siteName: site.name
    hostNameType: 'Verified'
    customHostNameDnsRecordType: 'CName'
    sslState: certExists ? 'SniEnabled' : 'Disabled'
    thumbprint: certExists ? customDomainCertThumbprint : null
  }
}

resource managedCert 'Microsoft.Web/certificates@2025-03-01' = if (bindCustomDomain && !certExists) {
  name: customDomain
  location: location
  properties: {
    serverFarmId: plan.id
    canonicalName: customDomain
  }
  dependsOn: [
    hostBinding
  ]
}

module sniBinding 'hostname-sni.bicep' = if (bindCustomDomain && !certExists) {
  name: 'black-editor-sni'
  params: {
    webAppName: site.name
    hostName: customDomain
    thumbprint: managedCert!.properties.thumbprint
  }
}

output webAppName string = site.name
output webAppId string = site.id
output defaultHostName string = site.properties.defaultHostName
output customDomainVerificationId string = site.properties.customDomainVerificationId
output principalId string = site.identity.principalId
output keyVaultName string = keyVault.name
output keyVaultUri string = keyVault.properties.vaultUri
