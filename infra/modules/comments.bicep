// Public comments API (comments-api/): storage account with the Comments, Inbox and Guards tables, a
// Flex Consumption Function App on Node 24 with Application Insights, its role assignments, and the
// editor's access to the tables. All in resource group black-editor, next to the editor and its vault.
//
// No keys anywhere: the storage account refuses shared-key access, the Function reaches its host
// storage, deployment container and tables with its system-assigned identity, Application Insights
// ingestion uses Entra auth, and secrets are Key Vault references.

param location string

@description('Storage account for the tables and the Function\'s deployment package. Globally unique, 3-24 lower-case letters and digits.')
@minLength(3)
@maxLength(24)
param storageAccountName string

param functionAppName string
param planName string
param appInsightsName string
param logAnalyticsName string

@description('Existing vault (created by app.bicep) that holds the comments secrets.')
param keyVaultName string

@description('Principal id of the editor web app\'s identity; it gets Storage Table Data Contributor for moderation.')
param editorPrincipalId string

@description('Site origins, prod first: CORS, and where /comments.json is read from.')
param siteOrigins array

@description('Host names the Turnstile widget may run on.')
param allowedHostnames array

param customDomain string
param bindCustomDomain bool
@description('Thumbprint of the site-scoped certificate for the custom domain, once it exists.')
param customDomainCertThumbprint string
param restrictToCloudflare bool
param cloudflareIpRanges array

@description('Upper bound on Flex Consumption instances: a cost ceiling under a flood.')
@minValue(1)
@maxValue(1000)
param maximumInstanceCount int = 10

@allowed([512, 2048, 4096])
param instanceMemoryMB int = 512

var deploymentContainer = 'app-package'
var tables = ['Comments', 'Inbox', 'Guards']
var keyVaultUri = 'https://${keyVaultName}${environment().suffixes.keyvaultDns}/'

// Key Vault secret names. Set by hand (see deploy.sh); ntfy ones are optional.
var secretNames = {
  turnstile: 'comments-turnstile-secret'
  ipHashKey: 'comments-ip-hash-key'
  ntfyTopicUrl: 'comments-ntfy-topic-url'
  ntfyToken: 'comments-ntfy-token'
}

// Built-in role definition ids.
var roles = {
  storageBlobDataOwner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'
  storageTableDataContributor: '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
  keyVaultSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6'
  monitoringMetricsPublisher: '3913510d-42f4-4e42-8a64-420c390055eb'
}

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

// ---- Storage -----------------------------------------------------------------

resource storage 'Microsoft.Storage/storageAccounts@2026-09-01' = {
  name: storageAccountName
  location: location
  kind: 'StorageV2'
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    defaultToOAuthAuthentication: true
    allowCrossTenantReplication: false
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      defaultAction: 'Allow'
      bypass: 'AzureServices'
    }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2026-09-01' = {
  parent: storage
  name: 'default'
}

resource packageContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2026-09-01' = {
  parent: blobService
  name: deploymentContainer
  properties: {
    publicAccess: 'None'
  }
}

resource tableService 'Microsoft.Storage/storageAccounts/tableServices@2026-09-01' = {
  parent: storage
  name: 'default'
}

resource commentTables 'Microsoft.Storage/storageAccounts/tableServices/tables@2026-09-01' = [
  for table in tables: {
    parent: tableService
    name: table
  }
]

// ---- Monitoring --------------------------------------------------------------

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2025-07-01' = {
  name: logAnalyticsName
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
    workspaceCapping: {
      dailyQuotaGb: 1
    }
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: appInsightsName
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logAnalytics.id
    // Ingestion only with an Entra token (the Function's identity, Monitoring Metrics Publisher).
    DisableLocalAuth: true
  }
}

// ---- Function App (Flex Consumption) -----------------------------------------

resource plan 'Microsoft.Web/serverfarms@2025-03-01' = {
  name: planName
  location: location
  kind: 'functionapp'
  sku: {
    name: 'FC1'
    tier: 'FlexConsumption'
  }
  properties: {
    reserved: true
  }
}

resource site 'Microsoft.Web/sites@2025-03-01' = {
  name: functionAppName
  location: location
  kind: 'functionapp,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    publicNetworkAccess: 'Enabled'
    keyVaultReferenceIdentity: 'SystemAssigned'
    // Flex Consumption keeps certificates per app (needed for the comments.jussiroine.com certificate),
    // and it can only be turned on when the app is created. Documented in
    // https://learn.microsoft.com/azure/azure-functions/functions-infrastructure-as-code?pivots=flex-consumption-plan#site-scoped-certificates
    // but not yet in the Bicep type definitions for any Microsoft.Web API version.
    #disable-next-line BCP037
    siteScopedCertificatesEnabled: true
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${storage.properties.primaryEndpoints.blob}${deploymentContainer}'
          authentication: {
            type: 'SystemAssignedIdentity'
          }
        }
      }
      scaleAndConcurrency: {
        maximumInstanceCount: maximumInstanceCount
        instanceMemoryMB: instanceMemoryMB
      }
      // Newest GA Node.js on Flex Consumption (Node 26 is preview only).
      runtime: {
        name: 'node'
        version: '24'
      }
    }
    siteConfig: {
      minTlsVersion: '1.2'
      scmMinTlsVersion: '1.2'
      // The platform answers CORS preflights for these origins; the code sets no CORS headers.
      cors: {
        allowedOrigins: siteOrigins
        supportCredentials: false
      }
      // Direct *.azurewebsites.net traffic is limited to Cloudflare when restrictToCloudflare is on,
      // which also makes CF-Connecting-IP trustworthy. The SCM site keeps its own open rule set:
      // deploys reach it with an Entra token, basic auth is off.
      ipSecurityRestrictions: restrictToCloudflare ? cloudflareRules : []
      ipSecurityRestrictionsDefaultAction: restrictToCloudflare ? 'Deny' : 'Allow'
      scmIpSecurityRestrictionsUseMain: false
      scmIpSecurityRestrictionsDefaultAction: 'Allow'
      appSettings: [
        // Host storage through the managed identity (no connection string).
        { name: 'AzureWebJobsStorage__accountName', value: storage.name }
        { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' }
        // Not a secret: with DisableLocalAuth, ingestion also needs the Entra token below.
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
        { name: 'APPLICATIONINSIGHTS_AUTHENTICATION_STRING', value: 'Authorization=AAD' }
        { name: 'COMMENTS_TABLES_URL', value: 'https://${storage.name}.table.${environment().suffixes.storage}' }
        { name: 'COMMENTS_SITE_URLS', value: join(siteOrigins, ',') }
        { name: 'ALLOWED_HOSTNAMES', value: join(allowedHostnames, ',') }
        {
          name: 'TURNSTILE_SECRET'
          value: '@Microsoft.KeyVault(SecretUri=${keyVaultUri}secrets/${secretNames.turnstile})'
        }
        {
          name: 'IP_HASH_KEY'
          value: '@Microsoft.KeyVault(SecretUri=${keyVaultUri}secrets/${secretNames.ipHashKey})'
        }
        // Optional: while these secrets don't exist the references stay unresolved and the Function
        // treats them as unset (no push notifications).
        {
          name: 'NTFY_TOPIC_URL'
          value: '@Microsoft.KeyVault(SecretUri=${keyVaultUri}secrets/${secretNames.ntfyTopicUrl})'
        }
        {
          name: 'NTFY_TOKEN'
          value: '@Microsoft.KeyVault(SecretUri=${keyVaultUri}secrets/${secretNames.ntfyToken})'
        }
      ]
    }
  }
}

// Deploys use Entra (OIDC) only.
resource scmPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2025-03-01' = {
  parent: site
  name: 'scm'
  properties: {
    allow: false
  }
}

// ---- Custom domain (comments.jussiroine.com) ---------------------------------
// Bind with SSL off first (needs TXT asuid.comments and a DNS-only CNAME), then add the free managed
// certificate in the portal (Custom domains; Flex Consumption has site-scoped certificates and no
// CLI for them yet). deploy.sh then passes its thumbprint so re-runs keep the SNI binding.
resource hostBinding 'Microsoft.Web/sites/hostNameBindings@2025-03-01' = if (bindCustomDomain) {
  parent: site
  name: customDomain
  properties: {
    siteName: site.name
    hostNameType: 'Verified'
    customHostNameDnsRecordType: 'CName'
    sslState: empty(customDomainCertThumbprint) ? 'Disabled' : 'SniEnabled'
    thumbprint: empty(customDomainCertThumbprint) ? null : customDomainCertThumbprint
  }
}

// ---- Role assignments ----------------------------------------------------------

// Host storage (leases, timer state) and the deployment package.
resource fnBlobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, site.id, roles.storageBlobDataOwner)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.storageBlobDataOwner)
    principalId: site.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource fnTableRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, site.id, roles.storageTableDataContributor)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.storageTableDataContributor)
    principalId: site.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource editorTableRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, editorPrincipalId, roles.storageTableDataContributor)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.storageTableDataContributor)
    principalId: editorPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource keyVault 'Microsoft.KeyVault/vaults@2026-05-15' existing = {
  name: keyVaultName
}

// Read-only: the Function never writes secrets.
resource fnKeyVaultRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, site.id, roles.keyVaultSecretsUser)
  scope: keyVault
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.keyVaultSecretsUser)
    principalId: site.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource fnInsightsRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(appInsights.id, site.id, roles.monitoringMetricsPublisher)
  scope: appInsights
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.monitoringMetricsPublisher)
    principalId: site.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

output functionAppName string = site.name
output functionAppId string = site.id
output defaultHostName string = site.properties.defaultHostName
output customDomainVerificationId string = site.properties.customDomainVerificationId
output principalId string = site.identity.principalId
output storageAccountName string = storage.name
output tablesUrl string = 'https://${storage.name}.table.${environment().suffixes.storage}'
output keyVaultSecretNames object = secretNames
