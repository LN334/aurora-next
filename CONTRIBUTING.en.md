# Contributing

[简体中文](CONTRIBUTING.md) · **English**

## Environment

Windows 10 or 11, Node.js 24 or newer (CI uses 24; npm 10, which ships with Node 22, cannot read the current lockfile). On networks in mainland China, create `.npmrc` at the project root:

```ini
registry=https://registry.npmmirror.com
electron_mirror=https://npmmirror.com/mirrors/electron/
```

## Commands

```bash
npm ci              # install from the lockfile; postinstall runs patch-package and restores the vendor/ Kugou dependencies
npm install         # after adding or removing dependencies; npm 11 on Node 24 rewrites package-lock, use npx npm@10 install instead
npm run dev         # Vite HMR plus the Electron window
npm run typecheck   # type checks for both tsconfigs (main process and renderer)
npm test            # node --test
npm run vendor:deps # restore vendor/KuGouMusicApi runtime dependencies on their own (needed for packaging)
npm run dist        # build the Windows installer into release/
```

`npm run typecheck` and `npm test` must pass before committing.

## Layout

| Path | Responsibility |
| --- | --- |
| `electron/` | Main process: windows, protocols, platform integrations, downloads, updates, SMTC |
| `src/` | Renderer: pages, components, state, styles |
| `src/library/` | Local library and source abstraction |
| `native/smtc/` | System media control host (.NET) |
| `vendor/` | Third-party services shipped with the app (Kugou API) |
| `scripts/` | Build and packaging scripts |
| `docs/COPY.md` | UI copy rules; read it before changing any wording |

## Code conventions

- UI copy follows `docs/COPY.md`. Use full-width punctuation in Chinese; buttons and labels take no trailing period.
- Keep the local library and online sources apart: online tracks do not enter the `library` store.
- Platform differences stay inside `electron/<platform>/`; upper layers do not see upstream details.
- Add a new platform through the two seams, `src/library/source.ts` and `src/player/driver.ts`.
- Do not add dependencies that require native compilation; the existing `native/smtc` is the only exception.

## AI-assisted development

AI tools may be used for programming, including code generation, completion, refactoring, and documentation. Using a tool does not change accountability: code submitted under your name, whoever wrote it, carries the same review, testing, and maintenance responsibility as hand-written code.

When AI tools are used, these conditions apply:

1. **It runs.** Complete `npm run typecheck`, `npm test`, and `npm run build` locally before submitting; for changes touching the interface or the playback path, start the application and confirm the behavior. Generated code that has not been run is not accepted.
2. **It is explainable.** The submitter can state the reason for the change, its scope of impact, and how to roll back should it fail. Generated code that cannot be explained is not merged.
3. **No plagiarism.** Do not paste code from other projects without noting its source and license; do not bring in implementations whose licenses are incompatible with this project (MIT); do not submit another party's code as original work. When referring to an external implementation, note the source in the commit message or a comment.
4. **No fabrication.** Do not invent test results, reproduction steps, dependency versions, or upstream API behavior. Mark unverified parts as unverified in the pull request description rather than stating them in a definite tone.
5. **Disclosure.** State in the pull request description the extent of AI involvement — for example a generated first draft, an assisted refactor, or completion only. Disclosure itself does not affect review standards.

These conditions apply equally to documentation, configuration, and build script changes.

## Commits

- One change per commit. Prefix the message with `feat:` / `fix:` / `chore:` / `docs:`; the body explains why.
- Do not commit `dist/`, `release/`, `node_modules/`, or logs.

## Release

Pushing a tag publishes a build. `release.yml` builds the installer and writes the matching section of `CHANGELOG.md` into the release body:

```bash
# 1. bump version in package.json and add a section for it at the top of CHANGELOG.md
# 2. commit, then tag
git tag v0.17.0
git push origin v0.17.0
```

The tag must match `version` in `package.json`; the workflow fails otherwise. To republish an older version, run the Release workflow manually in Actions and supply the tag.

## Security

Report vulnerabilities through the channels in [SECURITY.md](SECURITY.en.md); do not post exploitable details in a public issue.

Participation in discussions and submissions is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.en.md).
