# Intune Software Metering Insights — Edge Extension

A Manifest V3 side panel that shows app-usage / software-metering KPIs, a
fleet-wide usage donut, and a sortable per-app table (with per-device
drilldown + CSV export) for Intune co-managed devices — without injecting
anything into the live Intune admin center page.

It reads the same data the standalone dashboard's **Software Metering**
sub-tab reads: the stdout that Intune captures from the
`scripts/software-metering-detect.ps1` Proactive Remediation (detection-only)
script, retrieved via Microsoft Graph
(`deviceManagement/deviceHealthScripts/{id}/deviceRunStates`). No Log
Analytics, Azure Monitor Agent, or new Azure infrastructure is required.

## Prerequisite: the metering script must already be deployed

This extension does not collect data on its own — it only reads what's
already been collected. Before it has anything to show:

1. Deploy `scripts/software-metering-detect.ps1` as a Windows Proactive
   Remediation (detection-script-only, no remediation script) — see
   `scripts/README.md`, or use the standalone dashboard's **⚡ Auto-deploy**
   button on its Software Metering sub-tab.
2. Note the resulting `deviceHealthScript` ID (a GUID). This is the value
   you'll paste into this extension's settings panel.
3. Allow at least one daily run cycle so devices have reported before
   testing.

## One-time setup: Azure AD redirect URI

This extension reuses the dashboard's existing public-client app
registration (`10c9e900-db54-4aa1-979e-1351338a8c9b`) — no new app
registration is needed, but the extension's redirect URI must be added to
it, and unpacked dev extensions get a random ID on every load unless you
pin one with a stable `key`.

### 1. Generate a stable extension key (once, locally)

```bash
openssl genrsa 2048 | openssl pkcs8 -topk8 -nocrypt -outform DER | openssl base64 -A
```

Do **not** commit the private key. Keep the base64 output somewhere local
(e.g. a password manager or a git-ignored file), and add it as a top-level
`"key"` field in your local copy of `manifest.json`:

```json
{
  "manifest_version": 3,
  "key": "<paste the base64 output here>",
  ...
}
```

This makes the extension's ID stable across reloads, which is required
because Azure AD redirect URIs must match exactly.

### 2. Load the extension and find its ID

1. Open `edge://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select this `extension/` folder.
4. Copy the extension ID shown on its card (a 32-character string).

### 3. Register the redirect URI

Your extension's redirect URI is:

```
https://<extension-id>.chromiumapp.org/
```

In the Azure AD app registration for `10c9e900-db54-4aa1-979e-1351338a8c9b`
(Azure Portal → App registrations → that app → Authentication), add the
URI above as a **public client / mobile and desktop** redirect URI, then
save.

If you don't have write access to that app registration, register a new
public-client Azure AD app instead (single redirect URI as above, no
client secret, `DeviceManagementConfiguration.Read.All` delegated
permission) and update the `CLIENT_ID` constant at the top of
`background.js`. Everything else works unchanged.

## Using the extension

1. Navigate to `https://intune.microsoft.com` (or
   `https://endpoint.microsoft.com`) in Edge. The toolbar icon's side panel
   becomes available for that tab.
2. Click the toolbar icon (or open the side panel) and click **Sign in**.
   Approve the Microsoft consent prompt for
   `DeviceManagementConfiguration.Read.All`.
3. Paste the tenant's metering script ID (the GUID from the Prerequisite
   step above) into the settings field and click **Save**.
4. The panel loads KPI tiles, a fleet-wide Active/Idle/Never-launched
   donut, and a sortable per-app table. Click an app row to drill into
   per-device usage; **Export CSV** works on both views.

Settings (the script ID) are stored per tenant in `chrome.storage.local`,
keyed by the tenant ID from your sign-in. Auth tokens live in
`chrome.storage.session` only — closing Edge clears them, matching the
standalone dashboard's no-persisted-refresh-token approach. Re-opening
Edge requires signing in again; a still-valid session simply refreshes
silently in the background without a popup.

## Notes

- No build step — plain ES modules and `chrome.*` APIs, matching the
  zero-dependency philosophy of the standalone dashboard (`index.html`).
- `icons/` is currently empty. The manifest omits the `icons` field, so
  Edge shows a generic placeholder icon; add `icon16.png` / `icon48.png` /
  `icon128.png` and an `"icons"` entry in `manifest.json` if you want a
  custom toolbar icon.
- v1 only ports the Software Metering sub-tab. The other dashboard tabs
  (Overview, Hardware, Failed Install, BitLocker, etc.) are out of scope
  for this extension but follow the same porting pattern if needed later.
