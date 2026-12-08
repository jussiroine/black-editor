// Second step of the custom-domain pattern: re-bind the host name with SNI SSL
// once the managed certificate exists.

param webAppName string
param hostName string
param thumbprint string

resource site 'Microsoft.Web/sites@2025-03-01' existing = {
  name: webAppName
}

resource binding 'Microsoft.Web/sites/hostNameBindings@2025-03-01' = {
  parent: site
  name: hostName
  properties: {
    siteName: webAppName
    hostNameType: 'Verified'
    customHostNameDnsRecordType: 'CName'
    sslState: 'SniEnabled'
    thumbprint: thumbprint
  }
}
