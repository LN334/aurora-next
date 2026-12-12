# Security Policy

[简体中文](SECURITY.md) · **English**

Aurora is a locally run Windows desktop player with no server component. This document covers supported versions, the vulnerability reporting channel, and the security trade-offs made deliberately, or not made, in the implementation.

## Supported versions

Security fixes are provided only for the [latest release](https://github.com/LN334/aurora-next/releases/latest). Older versions are not patched retroactively; upgrading is the fix.

## Reporting vulnerabilities

Do not disclose exploitable details in a public issue.

- **Preferred:** the repository's **Security** tab → **Report a vulnerability**. Only maintainers can see the content; discussion, fixes, and disclosure all happen in that channel.
- **If that entry point is unavailable:** open an issue stating only the affected version and the scope of impact (no reproduction details), ask for private contact, and a maintainer will move the report to a private channel.

Please include:

- the affected version and platform
- reproduction steps, or the smallest input that reliably triggers the problem
- the scope of impact: reading local files, obtaining login credentials, executing code, or making requests to an internal network
- whether the issue has already been disclosed elsewhere

**Response:** an initial reply within 7 days. After confirmation, a fix is released within 90 days, or the reason for not fixing is given. When a fix ships, the reporter is credited in the release notes with their consent.

## Security design

| Area | Current state |
| --- | --- |
| Renderer | Both windows enable `contextIsolation` and disable `nodeIntegration`; pages can use main-process capabilities only through the IPC channels exposed by the preload script |
| Credentials | Platform login state is encrypted with Electron `safeStorage` (DPAPI on Windows) and written to the user data directory; plaintext is never written to disk or logs |
| Logs | `%APPDATA%\Aurora2\logs\aurora.log` contains no credentials; login information is stripped before diagnostic text is exported |
| Local services | The QQ Music and Kugou API services run in child processes bound to `127.0.0.1` on random ports; they never listen on LAN-reachable addresses |
| Online audio proxy | `aurora-remote://` accepts only `http` and `https`, and rejects loopback, private ranges, link-local, CGNAT, and multicast addresses, so pages cannot use it to reach an internal network |
| Local media | `aurora-media://` serves only local files already added to the library |
| Updates | Release assets are read through the GitHub REST API, and the downloaded installer is verified against its `sha512` |
| Dependencies | `package-lock.json` is committed and Dependabot monitors known vulnerabilities |

## Known risks

- **The installer is not code-signed.** SmartScreen will warn on first run; choose "More info" and then "Run anyway". Download only from this repository's Releases page; treat an `Aurora-*-Setup.exe` from any other source as untrusted.
- **The online integrations are third-party reverse-engineered implementations.** Login credentials are forwarded by this application to the corresponding platforms and may be identified by their risk controls. That risk is inherent to this kind of API and is outside this project's code security boundary.
- **`vendor/KuGouMusicApi` contains WeChat constants that ship with the Kugou client.** Its `wx_appid`, `wx_lite_appid`, `wx_secret`, and `wx_lite_secret` come from the upstream public repository of that reverse-engineering project; they are client identifiers Kugou Music uses for WeChat QR login, not credentials of this project or the repository owner, and cannot be revoked or rotated from this repository. GitHub secret scanning flags the two AppIDs and they are recorded as "won't fix" under Security → Secret scanning. These values are distributed with the release package as an established functional dependency.
- **The boundary of `safeStorage` is the current Windows user.** Other processes running as the same account can decrypt this application's credentials. An attacker who can already execute code as that identity is outside the threat model.
- **Development-time vulnerabilities in third-party dependencies.** Vulnerabilities in `devDependencies` do not enter the release artifacts but are still tracked and upgraded where a workable version exists. `glob@7.2.3` (pulled in through `electron-winstaller` → `temp` → `rimraf@2`) currently has no automatic fix path: `rimraf@2` accepts only callback-style APIs while `glob@14` exposes a Promise-only interface, so forcing the override breaks packaging outright; Dependabot likewise reports `fix_available: false` for it with `rimraf` as the blocker. That chain runs only for the Squirrel.Windows target, and this project ships NSIS installers only, so the entry is kept and its version range is ignored in the Dependabot configuration.

## Out of scope

- Upstream API failures, rate limiting, account bans, and regional restrictions
- SmartScreen prompts caused by the absence of code signing
- Issues that require administrator privileges or physical access to the machine
- Vulnerabilities in unrelated third-party packages; report those to their maintainers
- Social engineering and account compromise

## Hardening advice

- Update to the latest release from the Releases page regularly
- Do not use proxies or modified installers from unknown sources
- On a shared computer, remove user data through the installer prompt before uninstalling
