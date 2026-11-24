# Terrarium for iPhone

A SwiftUI app for watching and running one or more Terrarium offices from your phone:
Board (tasks by column, priority, assignee, requirements x/y, goal bar), Inbox (answer questions,
sign-offs and budget items, or type a reply), Team (status, model, pause/resume), the office bar
with STOP / Resume, and a task screen with requirements, progress, history and the full record.
It polls `GET /api/state?rev=<last>` every 3 s (204 = nothing changed).

```
mobile/
  project.yml                 XcodeGen spec (the .xcodeproj is generated, not stored)
  Terrarium/*.swift           the app (iOS 16+)
  .github/workflows/ios.yml   GitHub Actions: builds an unsigned Terrarium.ipa on macOS
  mock/server.mjs             mock office API for development (no dependencies)
  mock/contract.test.mjs      the app's requests, checked against the mock and the real lib/api.js
```

## Why this build path

There is no Mac here, and iOS apps can only be compiled with Xcode on macOS. So:

1. A **GitHub Actions macOS runner** generates the project with XcodeGen and builds the app for
   devices **without signing** (`CODE_SIGNING_ALLOWED=NO`), then zips `Payload/Terrarium.app` into
   `Terrarium.ipa`.
2. **iloader** (already installed) signs that .ipa with your Apple ID and installs it, the same
   way it installs SideStore. No paid developer account is needed.

Cost: macOS runners are free on **public** repositories. On a private repository they use
10× minutes from the free 2,000/month, so one ~5-minute build counts as ~50 minutes.

## 1. Put `mobile/` on GitHub (needs your OK and account)

The workflow expects this folder to be the root of its own repository:

```powershell
cd <path to Terrarium>\mobile
```

```powershell
git init -b main; git add .; git commit -m "Terrarium mobile app"
```

```powershell
gh repo create terrarium-mobile --private --source . --push
```

(`--public` instead of `--private` makes the macOS minutes free. The repo holds no secrets.)

The push starts the **Build iOS app** workflow. Later builds: push again, or run it by hand under
the repository's **Actions** tab → *Build iOS app* → *Run workflow*.

## 2. Download the .ipa

```powershell
gh run download --repo <your-user>/terrarium-mobile --name Terrarium-ipa --dir $HOME\Downloads\terrarium-ipa
```

Or: Actions → the latest green run → *Artifacts* → **Terrarium-ipa** (a .zip holding `Terrarium.ipa`; unzip it).

## 3. Install with iloader

1. Plug the iPhone into the PC by USB, unlock it, tap **Trust**.
2. Open **iloader**, sign in with your Apple ID.
3. Choose the option to install your own IPA and pick `Terrarium.ipa`.
   If your iloader version only offers SideStore: install SideStore with it, copy `Terrarium.ipa`
   to the phone (Files / AirDrop), then SideStore → **My Apps** → **+** → pick the file.
4. First launch on the phone: Settings → General → **VPN & Device Management** → trust your Apple ID.
   iOS 16+: also Settings → Privacy & Security → **Developer Mode** → On (restarts the phone).

Free Apple IDs: apps expire after **7 days** (re-install, or let SideStore refresh) and at most 3
sideloaded apps at once.

## 4. Connect to an office

On the PC, in Terrarium: **Team → 📱 Phone**. Set the remote address to the PC's Tailscale IP
(`tailscale ip -4`, a `100.x.y.z` address) or `0.0.0.0`, then restart DeepSeek Harness so the host
listens there. That screen shows the **remote token** (also in `<dataDir>\remote-token`).

On the phone (Tailscale on): **+** → name, `http://100.x.y.z:47900` (or `http://<pc-name>:47900`
with MagicDNS), the token → Save. Add one entry per office. The list, tokens included, is stored in
the iOS Keychain (this device only). Swipe an entry to edit or remove it.

Every request carries `Authorization: Bearer <token>`; a wrong token shows "Wrong remote token" in
the bar. Traffic is plain HTTP inside the tailnet, which WireGuard encrypts; do not expose the port
to the internet.

## Developing against the mock

```powershell
node mobile\mock\server.mjs
```

Serves a sample office on `http://0.0.0.0:47901`, token `dev-token` (`PORT`, `BIND`, `TOKEN` env vars
change them). It ticks a requirement every 5 s so you can watch polling work, and supports
everything the app does: state with `?rev=`/204, stop/resume, inbox answers, pause/resume, the long
record. Point the app at `http://<pc tailscale ip>:47901` (Windows Firewall may ask to allow Node).

```powershell
node --test mobile\mock\contract.test.mjs
```

Runs the app's exact request sequence against the mock **and** the real `lib/api.js` with a
temporary store, and checks every field the Swift decoder requires. (In the standalone repo the
real-API half is skipped, since `lib/` is not there.)

## Not verified here

- **The Swift code has not been compiled.** There is no Swift toolchain or Mac on this PC; the first
  GitHub Actions run is the first compile. If it fails, the log names the file and line.
- The iloader "install your own IPA" step is from its sideloading library, not tried with this app.
- Not run on a phone or simulator: layout, Keychain behaviour under a free-account signature, and
  reaching the PC over Tailscale are untested.
- No app icon (iOS shows a blank one).
