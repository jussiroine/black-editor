// Private drafts container and container-scoped data roles for the editor's
// managed identity, in the existing storage account (its own resource group).
// Account-level settings (versioning, soft delete, keys) are left untouched:
// the app keeps its own draft revisions.

param storageAccountName string
param imagesContainer string
param draftsContainer string

@description('Principal id of the web app system-assigned identity.')
param principalId string

@description('Resource id of the web app, used for stable role assignment names.')
param webAppId string

// Built-in role definition id.
var storageBlobDataContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'

resource account 'Microsoft.Storage/storageAccounts@2026-09-01' existing = {
  name: storageAccountName
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2026-09-01' existing = {
  parent: account
  name: 'default'
}

resource images 'Microsoft.Storage/storageAccounts/blobServices/containers@2026-09-01' existing = {
  parent: blobService
  name: imagesContainer
}

resource drafts 'Microsoft.Storage/storageAccounts/blobServices/containers@2026-09-01' = {
  parent: blobService
  name: draftsContainer
  properties: {
    publicAccess: 'None'
  }
}

resource imagesRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(images.id, webAppId, storageBlobDataContributor)
  scope: images
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataContributor)
    principalId: principalId
    principalType: 'ServicePrincipal'
  }
}

resource draftsRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(drafts.id, webAppId, storageBlobDataContributor)
  scope: drafts
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataContributor)
    principalId: principalId
    principalType: 'ServicePrincipal'
  }
}
