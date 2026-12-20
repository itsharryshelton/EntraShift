<#
.SYNOPSIS
    EntraShift — create or reconcile the Entra ID app registrations with their exact
    least-privilege Microsoft Graph permission sets, mint client secrets, and print the values
    to paste into EntraShift.

.DESCRIPTION
    Uses the Microsoft.Graph PowerShell SDK. Three roles:

      -Role source        Create/reconcile the SOURCE migration app (run in the source tenant).
      -Role destination   Create/reconcile the DESTINATION migration app (run in the destination
                          tenant).
      -Role sso           Reconcile the Microsoft Graph permissions of an EXISTING MSP-tenant UI
                          SSO app (run in the MSP tenant). The SSO app itself (redirect URI,
                          groups claim, assignment) is created by hand — see
                          docs/app-registrations.md §1. This mode never creates it.

    Run it once per tenant, connected to that tenant, selecting the matching -Role:

        # Source tenant
        Connect-MgGraph -TenantId <SOURCE_TENANT_ID> -Scopes "Application.ReadWrite.All","AppRoleAssignment.ReadWrite.All"
        ./New-EntraShiftAppRegistrations.ps1 -Role source -TenantId <SOURCE_TENANT_ID>

        # Destination tenant
        Connect-MgGraph -TenantId <DEST_TENANT_ID> -Scopes "Application.ReadWrite.All","AppRoleAssignment.ReadWrite.All"
        ./New-EntraShiftAppRegistrations.ps1 -Role destination -TenantId <DEST_TENANT_ID>

        # MSP tenant (UI SSO app, already created by hand)
        Connect-MgGraph -TenantId <MSP_TENANT_ID> -Scopes "Application.ReadWrite.All","AppRoleAssignment.ReadWrite.All"
        ./New-EntraShiftAppRegistrations.ps1 -Role sso -AppId <SSO_APP_CLIENT_ID> -TenantId <MSP_TENANT_ID>

    Microsoft Graph permissions (least privilege — see docs/app-registrations.md for why each
    one is needed):

      SOURCE (application)
        User.Read.All                  Directory discovery
        MailboxItem.Export.All         Full-fidelity mailbox export (mail/calendar/contacts)
        MailboxFolder.Read.All         Folder enumeration + delta
        MailboxSettings.Read           Mailbox settings capture
        Files.Read.All                 OneDrive content read

      DESTINATION (application)
        User.ReadWrite.All             User provisioning (narrower than Directory.ReadWrite.All)
        Domain.Read.All                Default domain for auto_create target UPNs
        MailboxItem.ImportExport.All   Mailbox import
        MailboxFolder.ReadWrite.All    Folder creation
        Files.ReadWrite.All            OneDrive content write
        Sites.FullControl.All          OneDrive pre-provisioning

      SSO (MSP tenant)
        openid, profile, email         Delegated: sign-in (the only scopes the Worker requests)
        GroupMember.Read.All           Application: resolve group-claim overage through
        User.ReadBasic.All             checkMemberGroups (Microsoft lists this pair as the least
                                       privileged application permissions for that call)

    Directory.ReadWrite.All is DELIBERATELY EXCLUDED as over-scoped (SoW §1).

    Reconciliation: the Microsoft Graph entry of the app's requiredResourceAccess is set to
    EXACTLY the set above (extra Graph permissions are removed from the request list; entries for
    other APIs are kept and reported). With -GrantAdminConsent, Graph application permissions
    that are consented but no longer wanted are revoked too.

    Idempotency: re-running finds the existing app (by -AppId, else by display name) and
    reconciles it instead of creating a duplicate. A new client secret is only created when
    -RotateSecret is passed or when a migration app is created for the first time, because
    secrets cannot be read back after creation.

.PARAMETER Role
    'source', 'destination' or 'sso'. Selects the permission set and the default display name.

.PARAMETER AppId
    Client (application) ID of an existing app to reconcile. Optional for source/destination
    (default: find by display name). For sso, pass -AppId or find the app by -SsoAppName.

.PARAMETER AppNamePrefix
    Display-name prefix for the migration apps. Defaults to 'EntraShift Migration'. Final name is
    "<prefix> (source)" / "<prefix> (destination)". Ignored for -Role sso.

.PARAMETER SsoAppName
    Display name used to find the SSO app when -AppId is not given. Default 'EntraShift UI'.

.PARAMETER TenantId
    Optional safety check: the tenant ID you intend to change. The script stops if the current
    Connect-MgGraph session is signed in to a different tenant.

.PARAMETER SecretMonths
    Client-secret lifetime in months (default 6). Keep short; rotate via the EntraShift UI.

.PARAMETER RotateSecret
    Mint a new client secret even if the app already exists. Existing secrets are left in place;
    delete the old one in the portal once EntraShift is using the new one.

.PARAMETER GrantAdminConsent
    Grant tenant-wide admin consent for the APPLICATION permissions programmatically (creates
    appRoleAssignments on the app's service principal) and revoke Graph application permissions
    that are no longer in the set. Requires Privileged Role Administrator or Global Administrator.
    Delegated scopes (sso) are not consented by this switch: use the printed admin-consent URL.
    If omitted, the script prints the admin-consent URL instead.

.EXAMPLE
    ./New-EntraShiftAppRegistrations.ps1 -Role source -WhatIf
    # Dry run: shows every create/update/grant that WOULD happen, changes nothing.

.EXAMPLE
    ./New-EntraShiftAppRegistrations.ps1 -Role destination -GrantAdminConsent -SecretMonths 3

.EXAMPLE
    ./New-EntraShiftAppRegistrations.ps1 -Role sso -AppId 00000000-0000-0000-0000-000000000000 -GrantAdminConsent
    # Upgrade an existing SSO app: adds GroupMember.Read.All + User.ReadBasic.All (application)
    # and consents them.

.NOTES
    Requires: Microsoft.Graph module (Install-Module Microsoft.Graph -Scope CurrentUser).
    Connect first with Connect-MgGraph using at minimum:
        Application.ReadWrite.All        (create/update app + secret)
        AppRoleAssignment.ReadWrite.All  (grant/revoke admin consent, only with -GrantAdminConsent)

    SECURITY: A generated client secret is printed ONCE. Paste a migration-app secret straight
    into the EntraShift Tenant Connections screen (it is AES-256-GCM envelope-encrypted in the
    Worker; only ciphertext is stored in D1). An SSO-app secret goes into the Worker Secret
    OIDC_CLIENT_SECRET (wrangler secret put). Do NOT store it in a file, ticket, or chat.

    PROTOTYPE tooling pending the IT/security review gate (SoW §5). Have a qualified engineer
    review scoping (see the ApplicationAccessPolicy section printed at the end) before connecting
    a production tenant.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('source', 'destination', 'sso')]
    [string]$Role,

    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')]
    [string]$AppId,

    [ValidateNotNullOrEmpty()]
    [string]$AppNamePrefix = 'EntraShift Migration',

    [ValidateNotNullOrEmpty()]
    [string]$SsoAppName = 'EntraShift UI',

    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')]
    [string]$TenantId,

    [ValidateRange(1, 24)]
    [int]$SecretMonths = 6,

    [switch]$RotateSecret,

    [switch]$GrantAdminConsent
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Microsoft Graph resource (service principal) appId — constant across every tenant.
$GraphAppId = '00000003-0000-0000-c000-000000000000'

# Least-privilege permission sets, keyed by role. Application = app roles ('Role'),
# Delegated = OAuth2 permission scopes ('Scope').
# We resolve each name -> GUID at runtime from the tenant's Graph service principal so the script
# never depends on hardcoded IDs drifting. The GUIDs below are documented for reference only:
#
#   User.Read.All                 df021288-bdef-4463-88db-98f22de89214  (application)
#   User.ReadWrite.All            741f803b-c850-494e-b5df-cde7c675a1ca  (application)
#   Domain.Read.All               dbb9058a-0e50-45d7-ae91-66909b5d4664  (application)
#   GroupMember.Read.All          98830695-27a2-44f7-8c18-0c3ebc9698f6  (application)
#   User.ReadBasic.All            97235f07-e226-4f63-ace3-39588e11d3a1  (application)
#   MailboxItem.Export.All        937550e9-33a3-494b-88ae-d9cd394b1fbb  (application)
#   MailboxItem.ImportExport.All  76577085-e73d-4f1d-b26a-85fb33892327  (application)
#   MailboxFolder.Read.All        99280d24-a782-4793-93cc-0888549957f6  (application)
#   MailboxFolder.ReadWrite.All   fef87b92-8391-4589-9da7-eb93dab7dc8a  (application)
#   MailboxSettings.Read          40f97065-369a-49f4-947c-6a255697ae91  (application)
#   Files.Read.All                01d4889c-1287-42c6-ac1f-5d1e02578ef6  (application)
#   Files.ReadWrite.All           75359482-378d-4052-8f01-80520e7db3cd  (application)
#   Sites.FullControl.All         a82116e5-55eb-4c41-a434-62fe8a61c773  (application)
#   openid                        37f7f235-527c-4136-accd-4a02d197296e  (delegated)
#   profile                       14dad69e-099b-42c9-810b-d002981feec1  (delegated)
#   email                         64a6cdd6-aab1-4aaf-94b8-3cc8405e90d0  (delegated)
$PermissionSets = @{
    source      = @{
        Application = @(
            'User.Read.All',
            'MailboxItem.Export.All',
            'MailboxFolder.Read.All',
            'MailboxSettings.Read',
            'Files.Read.All'
        )
        Delegated   = @()
    }
    destination = @{
        Application = @(
            'User.ReadWrite.All',
            'Domain.Read.All',
            'MailboxItem.ImportExport.All',
            'MailboxFolder.ReadWrite.All',
            'Files.ReadWrite.All',
            'Sites.FullControl.All'
        )
        Delegated   = @()
    }
    sso         = @{
        Application = @('GroupMember.Read.All', 'User.ReadBasic.All')
        Delegated   = @('openid', 'profile', 'email')
    }
}

# --- Helpers -------------------------------------------------------------------------------

# Entra ID replicates new objects asynchronously: a call that references an app or service
# principal created a moment ago can fail with "does not exist". Retry with a growing delay.
function Invoke-EntraRetry {
    param(
        [Parameter(Mandatory = $true)][scriptblock]$Action,
        [Parameter(Mandatory = $true)][string]$What,
        [int]$Attempts = 6
    )
    for ($i = 1; $i -le $Attempts; $i++) {
        try {
            return (& $Action)
        }
        catch {
            if ($i -eq $Attempts) { throw }
            $delay = 5 * $i
            Write-Warning "$What failed (attempt $i of $Attempts): $($_.Exception.Message). Retrying in $delay s (directory replication)."
            Start-Sleep -Seconds $delay
        }
    }
}

# OData string literal: single quotes are doubled.
function ConvertTo-ODataString([string]$Value) {
    return $Value.Replace("'", "''")
}

# --- Preconditions -------------------------------------------------------------------------
foreach ($mod in @('Microsoft.Graph.Authentication', 'Microsoft.Graph.Applications')) {
    if (-not (Get-Module -ListAvailable -Name $mod)) {
        throw "Required module '$mod' is not installed. Run: Install-Module Microsoft.Graph -Scope CurrentUser"
    }
}

$ctx = Get-MgContext
if (-not $ctx) {
    throw "Not connected. Run Connect-MgGraph -TenantId <TENANT_ID> -Scopes 'Application.ReadWrite.All','AppRoleAssignment.ReadWrite.All' first, then re-run for -Role $Role."
}

$connectedTenantId = [string]$ctx.TenantId
if ($TenantId -and ($connectedTenantId -ne $TenantId)) {
    throw "Connected to tenant $connectedTenantId but -TenantId is $TenantId. Run Connect-MgGraph -TenantId $TenantId and try again."
}

# Warn early about missing delegated scopes (app-only connections report roles differently).
if ([string]$ctx.AuthType -eq 'Delegated') {
    $neededScopes = @('Application.ReadWrite.All')
    if ($GrantAdminConsent) { $neededScopes += 'AppRoleAssignment.ReadWrite.All' }
    $granted = @($ctx.Scopes)
    foreach ($s in $neededScopes) {
        if ($granted -notcontains $s) {
            Write-Warning "The Graph session was not granted '$s'. Reconnect with Connect-MgGraph -Scopes $($neededScopes -join ',') if the next steps fail."
        }
    }
}

if ($Role -eq 'sso') {
    $displayName = $SsoAppName
}
else {
    $displayName = "$AppNamePrefix ($Role)"
}
$wantedApplication = @($PermissionSets[$Role].Application)
$wantedDelegated = @($PermissionSets[$Role].Delegated)

Write-Host ""
Write-Host "EntraShift App Registration — role '$Role'" -ForegroundColor Cyan
Write-Host "  Tenant:      $connectedTenantId"
Write-Host "  App:         $(if ($AppId) { "appId $AppId" } else { "display name '$displayName'" })"
Write-Host "  Application: $(if ($wantedApplication.Count) { $wantedApplication -join ', ' } else { '(none)' })"
Write-Host "  Delegated:   $(if ($wantedDelegated.Count) { $wantedDelegated -join ', ' } else { '(none)' })"
Write-Host ""

# --- Resolve the Graph service principal + map permission names -> GUIDs -------------------
$graphSp = Get-MgServicePrincipal -Filter "appId eq '$GraphAppId'" | Select-Object -First 1
if (-not $graphSp) { throw "Microsoft Graph service principal not found in tenant $connectedTenantId." }

# NB: use distinct variable names ($appRole, $scope) here. `$role` would collide with the
# [ValidateSet]-constrained $Role parameter (PowerShell variable names are case-insensitive),
# and assigning an app-role object to it throws a validation MetadataError under
# $ErrorActionPreference='Stop', aborting the script before anything is created.
$wantedAppRoles = @(foreach ($permName in $wantedApplication) {
        $appRole = $graphSp.AppRoles |
            Where-Object { $_.Value -eq $permName -and $_.AllowedMemberTypes -contains 'Application' } |
            Select-Object -First 1
        if (-not $appRole) {
            throw "App role '$permName' (Application) not found on Microsoft Graph in this tenant. Verify the permission name."
        }
        [PSCustomObject]@{ Name = $permName; Id = [string]$appRole.Id }
    })

$wantedScopes = @(foreach ($permName in $wantedDelegated) {
        $scope = $graphSp.Oauth2PermissionScopes | Where-Object { $_.Value -eq $permName } | Select-Object -First 1
        if (-not $scope) {
            throw "Delegated permission '$permName' not found on Microsoft Graph in this tenant. Verify the permission name."
        }
        [PSCustomObject]@{ Name = $permName; Id = [string]$scope.Id }
    })

# StrictMode-safe id lists (member access on an empty array throws under StrictMode).
$wantedAppRoleIds = @($wantedAppRoles | ForEach-Object { $_.Id })
$wantedScopeIds = @($wantedScopes | ForEach-Object { $_.Id })

$graphResourceAccess = @(
    @($wantedAppRoles | ForEach-Object { @{ Id = $_.Id; Type = 'Role' } })   # application
    @($wantedScopes | ForEach-Object { @{ Id = $_.Id; Type = 'Scope' } })    # delegated
)

# --- Find the application ------------------------------------------------------------------
if ($AppId) {
    $found = @(Get-MgApplication -Filter "appId eq '$AppId'" -All)
}
else {
    $found = @(Get-MgApplication -Filter "displayName eq '$(ConvertTo-ODataString $displayName)'" -All)
}
if ($found.Count -gt 1) {
    $ids = ($found | ForEach-Object { $_.AppId }) -join ', '
    throw "More than one app registration is named '$displayName' ($ids). Re-run with -AppId to pick one."
}
$existing = if ($found.Count -eq 1) { $found[0] } else { $null }

if (-not $existing -and ($Role -eq 'sso' -or $AppId)) {
    if ($Role -eq 'sso') {
        throw "SSO app not found ($(if ($AppId) { "appId $AppId" } else { "display name '$displayName'" })). Create it by hand first (docs/app-registrations.md §1), then re-run with -AppId."
    }
    throw "No app registration with appId $AppId exists in tenant $connectedTenantId."
}

# requiredResourceAccess: keep entries for other APIs untouched, set the Graph entry exactly.
function Get-ReconciledResourceAccess($App) {
    $result = @()
    if ($App) {
        foreach ($rra in @($App.RequiredResourceAccess)) {
            if (-not $rra -or $rra.ResourceAppId -eq $GraphAppId) { continue }
            Write-Warning "App also requests permissions on API $($rra.ResourceAppId); left unchanged. Remove it by hand if EntraShift does not need it."
            $result += @{
                ResourceAppId  = $rra.ResourceAppId
                ResourceAccess = @($rra.ResourceAccess | ForEach-Object { @{ Id = $_.Id; Type = $_.Type } })
            }
        }
    }
    $result += @{ ResourceAppId = $GraphAppId; ResourceAccess = $graphResourceAccess }
    return , $result
}

# Report Graph permissions the app currently requests that are not in the wanted set.
function Show-RemovedGraphPermissions($App) {
    $wantedIds = $wantedAppRoleIds + $wantedScopeIds
    foreach ($rra in @($App.RequiredResourceAccess)) {
        if (-not $rra -or $rra.ResourceAppId -ne $GraphAppId) { continue }
        foreach ($ra in @($rra.ResourceAccess)) {
            if ($wantedIds -contains [string]$ra.Id) { continue }
            $name = if ($ra.Type -eq 'Role') {
                ($graphSp.AppRoles | Where-Object { [string]$_.Id -eq [string]$ra.Id } | Select-Object -First 1).Value
            }
            else {
                ($graphSp.Oauth2PermissionScopes | Where-Object { [string]$_.Id -eq [string]$ra.Id } | Select-Object -First 1).Value
            }
            if (-not $name) { $name = $ra.Id }
            Write-Host "  - removing Graph $($ra.Type) '$name' from the requested permissions (not in the least-privilege set)." -ForegroundColor Yellow
        }
    }
}

# --- Create or update the application ------------------------------------------------------
$created = $false
if ($existing) {
    Write-Host "Found existing app (appId $($existing.AppId)); reconciling required permissions." -ForegroundColor Yellow
    Show-RemovedGraphPermissions $existing
    $requiredResourceAccess = Get-ReconciledResourceAccess $existing
    if ($PSCmdlet.ShouldProcess($displayName, 'Update requiredResourceAccess (least-privilege set)')) {
        Update-MgApplication -ApplicationId $existing.Id -RequiredResourceAccess $requiredResourceAccess
    }
    $app = $existing
}
else {
    $requiredResourceAccess = Get-ReconciledResourceAccess $null
    if ($PSCmdlet.ShouldProcess($displayName, 'Create application registration')) {
        $app = New-MgApplication -DisplayName $displayName `
            -SignInAudience 'AzureADMyOrg' `
            -RequiredResourceAccess $requiredResourceAccess `
            -Notes 'EntraShift M365 tenant-to-tenant migration app (application permissions, admin consent). Prototype pending security review.'
        $created = $true
        Write-Host "Created app (appId $($app.AppId))." -ForegroundColor Green
    }
    else {
        # -WhatIf: no object exists; synthesize a placeholder so the rest of the dry run prints.
        $app = [PSCustomObject]@{ Id = '<new>'; AppId = '<new-appId>' }
    }
}
$isPlaceholder = ($app.AppId -eq '<new-appId>')

# --- Ensure a service principal exists (needed for admin consent / assignments) ------------
$sp = $null
if (-not $isPlaceholder) {
    $sp = Get-MgServicePrincipal -Filter "appId eq '$($app.AppId)'" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $sp) {
        if ($PSCmdlet.ShouldProcess($displayName, 'Create service principal (enterprise app)')) {
            $appIdForSp = $app.AppId
            $sp = Invoke-EntraRetry -What 'Create service principal' -Action { New-MgServicePrincipal -AppId $appIdForSp }
            Write-Host "Created service principal (objectId $($sp.Id))." -ForegroundColor Green
        }
    }
}

# --- Client secret -------------------------------------------------------------------------
# Secrets cannot be read after creation, so only create one on first-create or -RotateSecret.
# The SSO app is never created here, so its secret is only minted with -RotateSecret.
$secretText = $null
$secretExpiry = $null
$needSecret = $RotateSecret -or ((-not $existing) -and $Role -ne 'sso')
if ($needSecret) {
    if ($PSCmdlet.ShouldProcess($displayName, "Create client secret (valid $SecretMonths months)")) {
        $pwCred = @{
            displayName = "EntraShift $Role secret (created $(Get-Date -Format yyyy-MM-dd))"
            endDateTime = (Get-Date).ToUniversalTime().AddMonths($SecretMonths).ToString('o')
        }
        $appObjectId = $app.Id
        $added = Invoke-EntraRetry -What 'Create client secret' -Action {
            Add-MgApplicationPassword -ApplicationId $appObjectId -PasswordCredential $pwCred
        }
        $secretText = $added.SecretText
        $secretExpiry = $added.EndDateTime
    }
}
else {
    Write-Host "App already exists and -RotateSecret not set — leaving existing secret(s) untouched." -ForegroundColor Yellow
}

# --- Admin consent (application permissions) -----------------------------------------------
if ($GrantAdminConsent) {
    if (-not $sp) {
        Write-Host "Admin consent skipped: no service principal yet (dry run)." -ForegroundColor Yellow
    }
    else {
        Write-Host "Reconciling tenant-wide admin consent for Graph application permissions..." -ForegroundColor Cyan
        $spId = $sp.Id
        $assignments = @(Invoke-EntraRetry -What 'Read app role assignments' -Action {
                Get-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $spId -All
            } | Where-Object { $_ -and $_.ResourceId -eq $graphSp.Id })

        foreach ($wanted in $wantedAppRoles) {
            if ($assignments | Where-Object { [string]$_.AppRoleId -eq $wanted.Id }) {
                Write-Host "  = $($wanted.Name) already consented."
                continue
            }
            if ($PSCmdlet.ShouldProcess($wanted.Name, 'Grant admin consent (appRoleAssignment)')) {
                $appRoleId = $wanted.Id
                Invoke-EntraRetry -What "Grant $($wanted.Name)" -Action {
                    New-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $spId `
                        -PrincipalId $spId -ResourceId $graphSp.Id -AppRoleId $appRoleId
                } | Out-Null
                Write-Host "  + $($wanted.Name) consented." -ForegroundColor Green
            }
        }

        # Least privilege: revoke Graph application permissions consented outside this set.
        foreach ($a in $assignments) {
            if ($wantedAppRoleIds -contains [string]$a.AppRoleId) { continue }
            $name = ($graphSp.AppRoles | Where-Object { [string]$_.Id -eq [string]$a.AppRoleId } | Select-Object -First 1).Value
            if (-not $name) { $name = [string]$a.AppRoleId }
            if ($PSCmdlet.ShouldProcess($name, 'Revoke admin consent (not in the least-privilege set)')) {
                Remove-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $spId -AppRoleAssignmentId $a.Id
                Write-Host "  - $name consent revoked (not in the least-privilege set)." -ForegroundColor Yellow
            }
        }
    }
}
elseif ($sp) {
    # Without -GrantAdminConsent we change nothing, but say if extra Graph roles are consented.
    $spId = $sp.Id
    $extra = @(Get-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $spId -All |
            Where-Object { $_ -and $_.ResourceId -eq $graphSp.Id -and ($wantedAppRoleIds -notcontains [string]$_.AppRoleId) })
    foreach ($a in $extra) {
        $name = ($graphSp.AppRoles | Where-Object { [string]$_.Id -eq [string]$a.AppRoleId } | Select-Object -First 1).Value
        Write-Warning "Graph application permission '$name' is consented on this app but is not in the least-privilege set. Re-run with -GrantAdminConsent to revoke it."
    }
}

# --- Output the values the engineer pastes into EntraShift ---------------------------------
$consentUrl = "https://login.microsoftonline.com/$connectedTenantId/adminconsent?client_id=$($app.AppId)"

Write-Host ""
Write-Host "==================================================================" -ForegroundColor Cyan
if ($Role -eq 'sso') {
    Write-Host " EntraShift UI SSO app — Worker configuration" -ForegroundColor Cyan
}
else {
    Write-Host " EntraShift $($Role.ToUpper()) app registration — copy into the UI" -ForegroundColor Cyan
}
Write-Host "==================================================================" -ForegroundColor Cyan
Write-Host "  Tenant ID : $connectedTenantId"
Write-Host "  Client ID : $($app.AppId)"
if ($secretText) {
    Write-Host "  Client Secret (SHOWN ONCE — paste now, never stored in plaintext):" -ForegroundColor Yellow
    Write-Host "    $secretText" -ForegroundColor Yellow
    Write-Host "  Secret expiry : $secretExpiry"
    if ($existing) {
        Write-Host "  The previous secret still works: delete it in the portal once EntraShift uses the new one." -ForegroundColor Gray
    }
}
else {
    Write-Host "  Client Secret : (unchanged — re-run with -RotateSecret to mint a new one)"
}
if (-not $GrantAdminConsent -or $wantedScopes.Count -gt 0) {
    Write-Host ""
    if ($GrantAdminConsent) {
        Write-Host "  Delegated scopes ($($wantedDelegated -join ', ')) still need admin consent. Have a Global/Privileged Role Admin open:"
    }
    else {
        Write-Host "  Admin consent NOT granted by this run. Have a Global/Privileged Role Admin open:"
    }
    Write-Host "    $consentUrl"
}
Write-Host ""
if ($Role -eq 'sso') {
    Write-Host "  Next: set ENTRA_TENANT_ID (tenant GUID above) and OIDC_CLIENT_ID in worker/wrangler.jsonc;" -ForegroundColor Gray
    Write-Host "        store a new secret with: wrangler secret put OIDC_CLIENT_SECRET" -ForegroundColor Gray
}
else {
    Write-Host "  Next: EntraShift → Tenant Connections → add the $Role tenant with the values above," -ForegroundColor Gray
    Write-Host "        then use the per-scope 'Test connection' button to verify every consent." -ForegroundColor Gray
}
Write-Host ""

if ($Role -ne 'sso') {
    # --- Optional mailbox scoping (RBAC for Applications / ApplicationAccessPolicy) --------
    # Application permissions grant TENANT-WIDE mailbox access. Where the customer requires it,
    # scope each migration app to only the migration-target mailboxes. Two mechanisms exist:
    #
    #  (A) ApplicationAccessPolicy (Exchange Online PowerShell) — scope Graph mailbox APIs to a
    #      mail-enabled security group. Run in the tenant that owns the mailboxes (source for
    #      export perms; destination for import perms):
    #
    #      Connect-ExchangeOnline -Organization <tenant.onmicrosoft.com>
    #      # 1. Create a mail-enabled security group holding ONLY the migration-target mailboxes:
    #      New-DistributionGroup -Name "EntraShift-Migration-Scope" -Type Security `
    #          -Members user1@contoso.com,user2@contoso.com
    #      # 2. Restrict this app registration to that group:
    #      New-ApplicationAccessPolicy -AppId <CLIENT_ID_FROM_ABOVE> `
    #          -PolicyScopeGroupId EntraShift-Migration-Scope@contoso.com `
    #          -AccessRight RestrictAccess `
    #          -Description "EntraShift migration app limited to in-scope mailboxes."
    #      # 3. Verify:
    #      Test-ApplicationAccessPolicy -AppId <CLIENT_ID> -Identity user1@contoso.com
    #      Test-ApplicationAccessPolicy -AppId <CLIENT_ID> -Identity outofscope@contoso.com  # should be Denied
    #
    #  (B) RBAC for Applications (newer, granular Exchange management-role scoping) — assign the
    #      app a management-role scope restricted to the migration-target recipients. See
    #      docs/app-registrations.md for the New-ManagementRoleAssignment recipe.
    #
    # NOTE: ApplicationAccessPolicy governs Exchange mailbox APIs only. Files.* (OneDrive) scoping
    # is enforced separately at the Sites/OneDrive layer — documented in docs/app-registrations.md.
    Write-Host "Mailbox scoping (ApplicationAccessPolicy / RBAC for Applications): see the commented" -ForegroundColor Gray
    Write-Host "recipe at the end of this script and docs/app-registrations.md." -ForegroundColor Gray
}
