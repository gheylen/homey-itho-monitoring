# Contributing

Thanks for helping. Bugs and ideas go to the [issues](https://github.com/gheylen/homey-itho-monitoring/issues); a security problem goes to [SECURITY.md](SECURITY.md), not to an issue.

## Setup

```sh
npm ci
npm run hooks   # the pre-commit gate below
```

The Homey CLI (`homey`) is not a dependency of this repository. Install it as Homey's documentation describes, or let `npx homey` fetch it. The gate needs it, and [gitleaks](https://github.com/gitleaks/gitleaks), and stops without them.

## Gates

The same gates run locally and in GitHub Actions:

- `npm run check`: ESLint, the tests (`node --test`), and `homey app validate --level publish`.
- The pre-commit hook (`.githooks/pre-commit`) runs the same, then fails when the `app.json` that validation builds differs from the staged one, and scans the staged changes with [gitleaks](https://github.com/gitleaks/gitleaks).
- CI (`.github/workflows/ci.yml`) runs lint and tests on Node 22, which Homey runs apps on, and Node 24, which the Homey CLI needs, plus the publish-level validation and the `app.json` check, on every pull request and every push to `main`. GitHub's secret scanning covers what the local gitleaks scan cannot see.

`app.json` is generated from `.homeycompose/` and `drivers/wpu/*.compose.json`: edit those, run validation, and commit the regenerated `app.json` with them.

## Releasing

A published GitHub release `vX.Y.Z` uploads version X.Y.Z to the Homey App Store as a draft (`.github/workflows/publish.yml`), after the CI checks pass on that tag and only when the tag is on `main`. Athom still approves every version before it goes live.

1. Set the version and the store changelog: `homey app version <patch|minor|major> --changelog.en "…" --changelog.nl "…" --changelog.de "…" --changelog.fr "…" --changelog.es "…"`. It updates `.homeycompose/app.json`, `app.json` and `.homeychangelog.json`.
2. Set the same version in `package.json` and `package-lock.json`: `npm version <X.Y.Z> --no-git-tag-version`.
3. Add the English entry to the top of `CHANGELOG.md`. `test/release.test.js` fails until all of these agree.
4. Commit, push to `main` and wait for CI. Then `homey app install` on a real Homey and read the status page: the tests only know a made-up server.
5. `gh release create vX.Y.Z --title X.Y.Z --notes "<the changelog entry>"`.
6. In the [Homey Developer Tools](https://tools.developer.homey.app), release the draft to Test and submit it for certification. The workflow's summary links the build.

The upload logs in with the owner's personal access token from [tools.developer.homey.app/me](https://tools.developer.homey.app/me), stored as the secret `HOMEY_PAT` in the repository environment `homey-app-store`, which only `v*` tags may use. Both workflows pin the Homey CLI in `HOMEY_CLI`; bump it in both at once (the test checks they match). Dependabot keeps the pinned GitHub Actions current.

## Code

- `lib/` holds the logic and never imports the Homey SDK. `app.js`, `api.js`, `drivers/` and `widgets/*/api.js` are thin wiring over it.
- Every name Itho uses (hosts, paths, metric names, report categories) lives in `lib/contract.js`. [docs/when-itho-changes.md](docs/when-itho-changes.md) says how to follow a change at Itho.
- Every text exists in English, Dutch, German, French and Spanish, in `locales/`, the manifests and the `README*.txt` store texts; `test/languages.test.js` checks that none is missing. German says "du", French "vous" and Spanish "tú", as Homey does.
- The app only reads. A change that writes to Itho's portal or controls the heat pump will not be merged; `test/readonly.test.js` checks the source for it.
- Known structure debt: `lib/wpu.js` (`WpuController`) carries most of a heat pump's behaviour. Splitting it into smaller parts is planned; until then, keep new logic in its own module and call it from there.

## Tests

- A test is named by the behaviour it checks.
- A fix comes with a test that fails without the fix.
- Tests run against fakes (`test/helpers.js`): no test reaches Itho or the network.

## Fixtures and privacy

Fixtures in `test/fixtures/` come from Itho's portal. Before one is committed:

- replace every identifier with a synthetic one: device ids as `00000000-0000-4000-8000-00000000000N`, serial numbers as `SN-TEST-N`, e-mail addresses on a `.test` domain, model codes as `00000`;
- remove addresses, names, tokens, session states, cookies and API keys;
- keep only the values a test needs, and nothing that tells about someone's household beyond that.

The same rule holds for issues, comments and documentation: no one's serial number, address, e-mail address or own energy figures.

## Licence

What you contribute is licensed under the GNU GPL, version 3 or later, like the rest of the app.
