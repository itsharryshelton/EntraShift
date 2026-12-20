# EntraShift — Microsoft Entra ID App Registrations

EntraShift uses **three** separate Entra ID app registrations. Keeping them separate is a
security requirement (SoW Phase 0/1): the UI sign-in app never touches migration data, and each
migration app lives in the tenant whose data it moves, with least-privilege application
permissions.

| #   | App registration                       | Tenant             | Auth model                                                                        | Purpose                              |
| :---| :--------------------------------------| :------------------| :---------------------------------------------------------------------------------| :------------------------------------|
| 1   | **EntraShift UI (SSO)**                | MSP tenant         | OIDC Auth-Code + PKCE (**delegated** sign-in) + two read-only **application** permissions for group overage | Gate the Web UI to MSP engineers     |
| 2   | **EntraShift Migration (source)**      | Source tenant      | Client credentials, **application** perms + admin consent                         | Export mail + files from source      |
| 3   | **EntraShift Migration (destination)** | Destination tenant | Client credentials, **application** perms + admin consent                         | Provision users, import mail + files |

All migration Graph permissions are **application permissions requiring admin consent** — never
delegated (SoW §1). **No global admin credentials are ever stored by EntraShift.**

> **Upgrading from an earlier release?** Two permissions were added: `GroupMember.Read.All` +
> `User.ReadBasic.All` (application) on the **UI SSO app**, and `Domain.Read.All` (application) on
> the **destination** app. Both need admin re-consent. See
> [deployment.md → Upgrading an existing deployment](./deployment.md#upgrading-an-existing-deployment).

---

## 1. MSP-tenant UI SSO app (OIDC, PKCE)

Created **once**, in the **MSP tenant** (the tenant hosting the engineers who operate EntraShift).
This is the app referenced by `OIDC_CLIENT_ID` / `ENTRA_TENANT_ID` / `ALLOWED_GROUP_ID` in
`worker/wrangler.jsonc`.

> `ENTRA_TENANT_ID` must be the MSP tenant's **GUID** (Directory (tenant) ID on the app's
> Overview page), not a domain such as `contoso.onmicrosoft.com`. The Worker uses it to build the
> token endpoint and the expected issuer, and compares it with the id_token's `tid` claim; a
> domain name never matches `tid`, so every sign-in would fail.

### 1.1 Create the registration

Microsoft Entra admin center → **Identity → Applications → App registrations → New registration**:

- **Name:** `EntraShift UI`
- **Supported account types:** *Accounts in this organizational directory only* (single tenant — MSP).
- **Redirect URI:** platform **Web**, value `https://entrashift.example.com/auth/callback`
  (must exactly match `OIDC_REDIRECT_URI` in `wrangler.jsonc`; use your real Worker hostname).

### 1.2 Authentication settings

- **Web** platform only. Add the callback URI above; add your local dev callback
  (`http://localhost:8787/auth/callback`) separately if used.
- **Front-channel logout URL:** optional (`https://entrashift.example.com/`).
- **Implicit/hybrid grants:** leave **all unchecked**. EntraShift uses **Authorization Code + PKCE**,
  handled server-side in the Worker — there is no token issued to the browser.
- **Allow public client flows:** **No**.

The Worker holds the app's client secret (`OIDC_CLIENT_SECRET`, a Worker Secret) and completes the
code exchange server-side. PKCE (S256) is still used as defence in depth per SoW Phase 0. The
`code_verifier`, `state`, `nonce` and post-login path travel in a short-lived (10 min) AES-GCM
**sealed cookie** (`__Host-es_auth`), not in D1 and never readable by the browser, so the
unauthenticated `/auth/login` route writes nothing to the database.

### 1.3 API permissions

Microsoft Graph:

| Permission | Type | Why |
| :--- | :--- | :--- |
| `openid` | Delegated | OIDC sign-in |
| `profile` | Delegated | Display name |
| `email` | Delegated | UPN/email for audit `actorUpn` |
| `GroupMember.Read.All` | **Application** | Group-claim overage: check the signed-in engineer's membership of `ALLOWED_GROUP_ID` |
| `User.ReadBasic.All` | **Application** | Same call: Microsoft documents `User.ReadBasic.All` **and** `GroupMember.Read.All` as the least-privileged application permissions for `POST /users/{id}/checkMemberGroups` |

`openid profile email` are the only scopes the Worker requests at sign-in. Grant admin consent
so engineers are not individually prompted.

**Why the two application permissions, and why they are least privilege.** If an engineer is a
member of more groups than fit in a token (200 for a JWT), Entra leaves the `groups` claim out
and sends an *overage* marker (`_claim_names.groups` / `hasgroups`) instead. The Worker then gets
an app-only token for **this same SSO app** (client credentials, MSP tenant) and calls
`POST /users/{oid}/checkMemberGroups` with only `ALLOWED_GROUP_ID`. That answers one yes/no
question per sign-in. The alternatives are broader: `Group.Read.All` also reads group properties
and conversations, `User.Read.All` reads full user profiles, and `Directory.Read.All` reads the
whole directory. Both permissions are read-only and only touch the MSP tenant, never a customer
tenant.

If the permissions are missing (or not consented), an overage user is **refused** (fail closed)
with a message asking an administrator to grant them; users whose token carries `groups` are
unaffected. If you never expect overage — for example the groups claim is limited to *groups
assigned to the application* (§1.4) — you may leave them out, but then any overage sign-in fails.

To add them to an existing SSO app, use the script in [§2.2](#22-run-the-script) with `-Role sso`
(it reconciles the Graph permission list of an existing app and can grant consent), or add them
by hand: **API permissions → Add a permission → Microsoft Graph → Application permissions →
`GroupMember.Read.All` and `User.ReadBasic.All` → Grant admin consent**.

### 1.4 Group claim + restrict to the MSP security group

Access is restricted to members of a designated MSP security group (SoW Phase 0). Two parts:

1. **Emit the group claim** — App registration → **Token configuration → Add groups claim** →
   *Security groups* (or, to make overage unlikely, *Groups assigned to the application*) → for
   the **ID token**, emit **Group ID**. The Worker checks for `ALLOWED_GROUP_ID` in the ID token's
   `groups` claim on every sign-in (or asks Graph on overage, §1.3), and `/auth/callback` rejects
   users outside the group.
2. **Enforce assignment (defence in depth)** — Enterprise applications → *EntraShift UI* →
   **Properties → Assignment required? = Yes**, then **Users and groups →** assign the MSP security
   group. Now Entra itself blocks non-members from completing sign-in, in addition to the Worker's
   group check.

### 1.5 Client secret

Create a client secret (short lifetime, e.g. 6 months). Store it as the Worker Secret
`OIDC_CLIENT_SECRET` (`wrangler secret put OIDC_CLIENT_SECRET`) — **never** in `wrangler.jsonc`,
source, or the browser. The same secret is used for the sign-in code exchange and for the
overage token in §1.3. See [deployment.md](./deployment.md).

---

## 2 & 3. Source and destination migration apps

These are created with the provided script,
[`scripts/New-EntraShiftAppRegistrations.ps1`](./scripts/New-EntraShiftAppRegistrations.ps1), which
resolves each permission name to its Microsoft Graph app-role GUID at runtime, creates the app
registration, mints a client secret, and (optionally) grants admin consent.

### 2.1 Permission sets (least privilege — SoW §1)

**Source tenant** (export):

| Permission | App-role GUID | Purpose |
| :--- | :--- | :--- |
| `User.Read.All` | `df021288-bdef-4463-88db-98f22de89214` | Directory discovery |
| `MailboxItem.Export.All` | `937550e9-33a3-494b-88ae-d9cd394b1fbb` | Full-fidelity mailbox export (mail, calendar, contacts) |
| `MailboxFolder.Read.All` | `99280d24-a782-4793-93cc-0888549957f6` | Folder enumeration + delta |
| `MailboxSettings.Read` | `40f97065-369a-49f4-947c-6a255697ae91` | Mailbox settings capture |
| `Files.Read.All` | `01d4889c-1287-42c6-ac1f-5d1e02578ef6` | OneDrive content read |

**Destination tenant** (provision + import):

| Permission | App-role GUID | Purpose |
| :--- | :--- | :--- |
| `User.ReadWrite.All` | `741f803b-c850-494e-b5df-cde7c675a1ca` | User provisioning (narrower than `Directory.ReadWrite.All`) |
| `Domain.Read.All` | `dbb9058a-0e50-45d7-ae91-66909b5d4664` | Default verified domain for `auto_create` target UPNs |
| `MailboxItem.ImportExport.All` | `76577085-e73d-4f1d-b26a-85fb33892327` | Mailbox import |
| `MailboxFolder.ReadWrite.All` | `fef87b92-8391-4589-9da7-eb93dab7dc8a` | Folder creation |
| `Files.ReadWrite.All` | `75359482-378d-4052-8f01-80520e7db3cd` | OneDrive content write |
| `Sites.FullControl.All` | `a82116e5-55eb-4c41-a434-62fe8a61c773` | OneDrive pre-provisioning |

**Why `Domain.Read.All`.** When a user is mapped as `auto_create` with no explicit target UPN or
target email, the Worker builds the UPN to create as `<source local part>@<destination default
domain>`, reading the default verified domain from `GET /domains`. Microsoft lists
`Domain.Read.All` as the least-privileged application permission for that call; the alternatives
(`Domain.ReadWrite.All`, `Directory.Read.All`) are broader. It is read-only and reveals only the
tenant's domain names. Without it, such a mapping is saved as `invalid` (no UPN could be derived)
instead of failing silently; mappings with an explicit target are unaffected.

> **`Directory.ReadWrite.All` is deliberately excluded** as over-scoped (SoW §1). Destination user
> provisioning uses the narrower `User.ReadWrite.All`. If a future feature genuinely needs directory
> write beyond user objects, it must be justified in a security review — do not add it here as a
> convenience.
>
> The GUIDs are documented for reference; the script does **not** hardcode them — it looks each up
> from the tenant's Microsoft Graph service principal so a Microsoft-side change can't silently
> mis-assign a role.

### 2.2 Run the script

Prerequisites: PowerShell 7+, `Install-Module Microsoft.Graph -Scope CurrentUser`.

```powershell
# --- SOURCE tenant ---
Connect-MgGraph -TenantId <SOURCE_TENANT_ID> `
  -Scopes "Application.ReadWrite.All","AppRoleAssignment.ReadWrite.All"
./scripts/New-EntraShiftAppRegistrations.ps1 -Role source -TenantId <SOURCE_TENANT_ID> -WhatIf   # dry run first
./scripts/New-EntraShiftAppRegistrations.ps1 -Role source -TenantId <SOURCE_TENANT_ID> -GrantAdminConsent

# --- DESTINATION tenant ---
Connect-MgGraph -TenantId <DEST_TENANT_ID> `
  -Scopes "Application.ReadWrite.All","AppRoleAssignment.ReadWrite.All"
./scripts/New-EntraShiftAppRegistrations.ps1 -Role destination -TenantId <DEST_TENANT_ID> -WhatIf
./scripts/New-EntraShiftAppRegistrations.ps1 -Role destination -TenantId <DEST_TENANT_ID> -GrantAdminConsent

# --- MSP tenant: add the overage permissions to the EXISTING UI SSO app (§1.3) ---
Connect-MgGraph -TenantId <MSP_TENANT_ID> `
  -Scopes "Application.ReadWrite.All","AppRoleAssignment.ReadWrite.All"
./scripts/New-EntraShiftAppRegistrations.ps1 -Role sso -AppId <OIDC_CLIENT_ID> -TenantId <MSP_TENANT_ID> -WhatIf
./scripts/New-EntraShiftAppRegistrations.ps1 -Role sso -AppId <OIDC_CLIENT_ID> -TenantId <MSP_TENANT_ID> -GrantAdminConsent
```

`-TenantId` is optional but recommended: the script stops if `Connect-MgGraph` is signed in to a
different tenant, so the source app can't end up in the destination tenant by mistake.

For `source`/`destination` the script prints **Tenant ID**, **Client ID**, and the **Client Secret
(shown once)**. Paste them straight into **EntraShift → Tenant Connections**. The secret is
AES-256-GCM envelope-encrypted in the Worker, bound to its tenant row; only ciphertext + IV are
written to D1 (see [security.md §3](./security.md#3-envelope-encryption-the-core-secret-handling-design)).
It is never returned to the browser and never logged.

`-Role sso` never creates an app (create the SSO app by hand, §1.1–1.5). It only sets the app's
Microsoft Graph permission list to `openid profile email` (delegated) + `GroupMember.Read.All` +
`User.ReadBasic.All` (application). It mints a secret only with `-RotateSecret`; that one goes into
`wrangler secret put OIDC_CLIENT_SECRET`.

**Idempotent reconciliation.** Re-running finds the app (by `-AppId`, else by display name; two
apps with the same name stop the script) and sets its Microsoft Graph permission list to
**exactly** the set above. Graph permissions outside the set are removed from the list and
printed. Permissions on other APIs are left alone, with a warning. With `-GrantAdminConsent`, Graph
application permissions that are consented but no longer in the set (for example a manually added
`Directory.ReadWrite.All`) are **revoked**; without it they are only reported. A new secret is
minted only on first creation or with `-RotateSecret` (Microsoft does not allow reading a secret
back after creation); the old secret keeps working until you delete it in the portal.

New apps and service principals take a few seconds to replicate in Entra ID; the script retries
the dependent calls (service principal, secret, consent) with a short back-off.

### 2.3 Admin consent

`-GrantAdminConsent` creates the `appRoleAssignments` (application permissions) programmatically
and requires the operator to be **Global Administrator** or **Privileged Role Administrator** in
that tenant. If you omit it — and for the delegated `openid profile email` on the SSO app — the
script prints the admin-consent URL:

```
https://login.microsoftonline.com/<TENANT_ID>/adminconsent?client_id=<CLIENT_ID>
```

Have an admin open it and consent. After a permission is **added** to an existing app (an upgrade),
consent must be granted again: the new permission is not effective until it is.

After consent, use the EntraShift **Tenant Connections → Test connection** button — it acquires an
app-only token and checks the `roles` claim against the permissions the Worker requires
(`REQUIRED_SCOPES` in `worker/src/graph/client.ts`), reporting per-permission pass/fail and any
missing consent (api-spec `POST /api/tenants/:id/test`).

> At the time of writing the destination test checks the five original destination permissions
> and does **not** check `Domain.Read.All`. Confirm that one in the Entra admin center (*Enterprise
> applications → EntraShift Migration (destination) → Permissions*) or by mapping one user as
> `auto_create` without a target and checking it resolves.

---

## 3. Scoping application permissions to migration targets (strongly recommended)

Application permissions like `MailboxItem.Export.All` and `Files.ReadWrite.All` are **tenant-wide**
by default — the app can touch *every* mailbox/drive. Where the customer requires it (and for pilots
this should be the default), scope each app to only the migration-target users. Do this **before**
granting the app to a production tenant.

### 3.1 Exchange mailboxes — ApplicationAccessPolicy

Scopes the Graph mailbox import/export APIs to a mail-enabled security group. Run in the tenant that
owns the mailboxes (source for export; destination for import), via Exchange Online PowerShell:

```powershell
Connect-ExchangeOnline -Organization contoso.onmicrosoft.com

# 1. Group containing ONLY the in-scope mailboxes.
New-DistributionGroup -Name "EntraShift-Migration-Scope" -Type Security `
  -Members user1@contoso.com,user2@contoso.com

# 2. Restrict the migration app to that group.
New-ApplicationAccessPolicy -AppId <CLIENT_ID> `
  -PolicyScopeGroupId EntraShift-Migration-Scope@contoso.com `
  -AccessRight RestrictAccess `
  -Description "EntraShift migration app limited to in-scope mailboxes."

# 3. Verify — in-scope should be Granted, everyone else Denied.
Test-ApplicationAccessPolicy -AppId <CLIENT_ID> -Identity user1@contoso.com
Test-ApplicationAccessPolicy -AppId <CLIENT_ID> -Identity notinscope@contoso.com
```

Policy changes can take a few minutes to propagate. `ApplicationAccessPolicy` governs the Exchange
mailbox APIs only.

### 3.2 RBAC for Applications (newer, granular Exchange scoping)

Exchange Online's **RBAC for Applications** assigns a management role to the app's service principal
with a scope restricted to specific recipients — more granular and auditable than
`ApplicationAccessPolicy`:

```powershell
# Register the app as a service principal in Exchange RBAC, then scope a mail-read/write role
# to a management scope covering only the migration-target recipients.
New-ServicePrincipal -AppId <CLIENT_ID> -ObjectId <ENTERPRISE_APP_OBJECT_ID> `
  -DisplayName "EntraShift Migration (source)"

New-ManagementScope -Name "EntraShift-Scope" `
  -RecipientRestrictionFilter "CustomAttribute1 -eq 'EntraShiftMigrate'"

New-ManagementRoleAssignment -App <SERVICE_PRINCIPAL_ID> `
  -Role "Application Mail.Read" -CustomResourceScope "EntraShift-Scope"
```

Choose the Exchange application role matching the Graph permission you granted (e.g. the
`Application MailboxItem.Export` / `Application MailboxItem.ImportExport` roles). See
[RBAC for Applications in Exchange Online](https://learn.microsoft.com/exchange/permissions-exo/application-rbac).

### 3.3 OneDrive / SharePoint scoping

`ApplicationAccessPolicy` does **not** cover files. `Files.Read.All` / `Files.ReadWrite.All` /
`Sites.FullControl.All` are enforced at the SharePoint/OneDrive layer. Options:

- Prefer **`Sites.Selected`** with per-site grants where the workflow allows, instead of tenant-wide
  `Sites.FullControl.All`, and grant only the target users' OneDrive sites. (SoW lists
  `Sites.FullControl.All` for pre-provisioning; a security review may substitute `Sites.Selected`
  once the exact pre-provisioning calls are pinned down.)
- Otherwise, restrict operationally: the engine only ever touches the drives of users in the
  migration queue, and the audit log records every provisioning/job action.

---

## 4. Metering / billing warning (confirm before large migrations)

The **`MailboxItem.*`** mailbox import/export APIs may be **metered/billed by Microsoft**. Per SoW
§1.2, confirm the current metering and billing status for these APIs **before** running a large
migration, and surface the projected cost-per-GB to the engineer. The 20-item export batch cap and
Graph throttling — not bandwidth — dominate Exchange throughput, so a large mailbox estate can
generate a very large number of metered API calls. Validate cost against a pilot first (pilot gate,
SoW §5).

---

## 5. Post-setup checklist

- [ ] UI SSO app created in **MSP tenant**; redirect URI matches `OIDC_REDIRECT_URI`; groups claim
      emitted; assignment required + MSP security group assigned; `OIDC_CLIENT_SECRET` set as a
      Worker Secret; `ENTRA_TENANT_ID` set to the MSP tenant **GUID**.
- [ ] UI SSO app has `GroupMember.Read.All` + `User.ReadBasic.All` (application) with admin consent
      (or you have accepted that group-overage users are refused).
- [ ] Source migration app created; exactly the 5 source permissions above; admin consent granted.
- [ ] Destination migration app created; exactly the 6 destination permissions above (including
      `Domain.Read.All`); admin consent granted.
- [ ] `Directory.ReadWrite.All` **not** present on any app.
- [ ] Mailbox scoping (ApplicationAccessPolicy or RBAC for Applications) applied for pilots /
      where the customer requires it.
- [ ] `MailboxItem.*` metering/billing confirmed for the planned migration volume.
- [ ] Tenant Connections **Test connection** shows all scopes green for both tenants, and
      `Domain.Read.All` is confirmed on the destination app (see the note in §2.3).
