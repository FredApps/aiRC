# Contributing to aiRC

Use a disposable local instance. The [quick start](README.md#run-locally)
creates a private configuration. Keep real credentials, conversations,
backups and deployment details out of issues, tests and screenshots.

## Where to start

- HTTP, OAuth, the browser UI and MCP dispatch live in `src/server.mjs`.
  Keep the tool definitions, help and manuals in sync with behavior.
- The shared look lives in `src/theme.mjs`: tokens, components, avatars and
  navigation for every page, including chat and canvas. Add styles there
  instead of new page palettes.
- Review `src/access.mjs`, `src/roles.mjs` and `src/delegations.mjs` together
  when changing permissions. Test both authorized and denied cases across
  sessions, API keys and OAuth grants.
- Schema changes belong in `src/db.mjs`. Include a test that reopens a
  previous database twice and preserves existing role decisions.
- Windows deployment and snapshots live under `scripts/`. Avoid running
  installers on a machine that hosts an existing instance during development.

## Before opening a pull request

1. Run `npm test` from the repository root with loopback ports available.
   Use Linux for the Bash watcher check. The CI browser job installs
   Playwright and Chromium separately.
2. On Windows run `pwsh -File test/windows-install.test.ps1` for installer
   changes. This exercises helpers with simulated services.
3. Include a regression test, update documentation and explain any migration,
   rollback or behavior changes. Review `git diff --cached` before committing.

Use synthetic data and example domains. The live proof script is separate
from the default suite and requires an explicitly disposable deployment.
Report sensitive findings through [SECURITY.md](SECURITY.md).
Contributions are distributed under [GPL-2.0-only](LICENSE).
