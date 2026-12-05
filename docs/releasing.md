# Releasing

Releases are published by the release workflow, `.github/workflows/release.yml`, when a version tag is pushed.

1. The version and the changelog change together in a pull request. `npm version 0.3.0 --no-git-tag-version` updates `package.json` and `package-lock.json`. The changes since the last release are already in `CHANGELOG.md` under `## [Unreleased]`, so that heading becomes the version and the date, like `## [0.3.0] - 2026-12-06`, and a link for it goes at the bottom with the others.
2. Tagging the merged commit on `main`, such as `git tag v0.3.0 && git push origin v0.3.0`, starts the workflow. It checks that the tag matches `package.json` and is on `main`, and runs the type check and the full test suite. Then it stages the package on npm and creates the GitHub release from that version's section of the changelog.
3. A staged version isn't public until it's approved, under the Staged Packages tab on npmjs.com or with `npm stage approve <stage-id>`, with two-factor authentication.

If a run fails partway, it can be run again from the Actions tab. It skips staging when that version is already on npm, and updates the GitHub release if there's one already.

## npm access

The workflow stages releases through npm's trusted publishing, so no npm token is stored in GitHub. The package has a trusted publisher on npmjs.com, under its Settings tab: GitHub Actions, the user `denodell`, the repository `playwright-soak-test` and the workflow `release.yml`. Direct publishing is left off, so the workflow can only stage.
