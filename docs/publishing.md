# Publishing

How a version goes to npm. Every step is done by the maintainer; nothing publishes on its own: the first publication
is manual, and the release workflow is disabled until it is configured (section 3) and asks for an approval.

## 1. Release commit

1. Update `CHANGELOG.md` (move "Unreleased" under the new version and date) and the status note of the README.
2. Set `"version"` in `package.json` and `package-lock.json` (`npm version <version> --no-git-tag-version`). Since
   0.5.0 `package.json` has no `"private"`; never add it back (the release workflow refuses a private package).
3. `npm ci`, `npm run check`, then `npm run check:pack`.
4. Commit, then tag: `git tag v<version>` (the tag must equal `package.json` `version`).

## 2. First publication (manual)

npm trusted publishing can only be configured for a package that already exists, so the first version is published
by hand, from a clean checkout of the tag:

1. An npmjs.com account with two-factor authentication; `npm login`.
2. `npm ci && npm publish --access public` (`prepublishOnly` runs `npm run check`). This first version has no
   provenance statement (provenance is generated only in GitHub Actions).
3. Create the GitHub release of the tag, with the CHANGELOG section as release notes.

## 3. Automated publication (trusted publishing, OIDC)

No npm token is stored anywhere: GitHub Actions proves its identity to npm with a short-lived OIDC token.

1. **GitHub**, Settings, **Environments**, new environment `npm`: required reviewer = the maintainer (manual approval
   of each publication), deployment branches and tags restricted to the tag pattern `v*`. Create it **before** step 3:
   a workflow that names a missing environment creates it without protection.
2. **npmjs.com**, package settings, **Trusted publishing**, GitHub Actions: owner `Valou49c`, repository
   `homebridge-v2c-trydan`, workflow file `release.yml`, environment `npm`. Then, in **Publishing access**, choose
   "Require two-factor authentication and disallow tokens".
3. **GitHub**, Settings, Secrets and variables, Actions, **Variables**: `NPM_PUBLISH_ENABLED` = `true`. Until then, a
   pushed tag starts nothing.

Each later release: release commit (section 1), `git push`, then `git push origin v<version>`, approve the deployment
of the `Release` workflow, then create the GitHub release with the CHANGELOG section as notes.

The workflow refuses a tag that does not match the version, a package still `"private"`, and an npm older than
11.5.1; it runs lint, build, tests and the package content check before `npm publish --provenance --access public`.
Provenance requires a public repository.

## 4. Verified by Homebridge

The plugin was verified by Homebridge on 2026-11-28 (homebridge/plugins#1403); the badge is at the top of the README.
Criteria, to keep meeting with each version: <https://github.com/homebridge/plugins/wiki/Verified-Plugins>.
