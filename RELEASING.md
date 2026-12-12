# Releasing

`main` is the only release branch. Feature work lands through pull requests;
release tags are pushed from `main` after the version and changelog are ready.

## Checklist

1. Merge the feature PR into `main` with CI green (test matrix + client bundle).
2. Bump `package.json` `version` and move the `CHANGELOG.md` `Unreleased`
   entries into the new version section.
3. Commit the release prep (a small PR is fine) and let CI pass on `main`.
4. From an up-to-date `main`, create and push the tag:

   ```bash
   git switch main
   git pull --ff-only
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

5. The `Release` workflow checks that:
   - the tag is `vX.Y.Z` and matches `package.json`;
   - the tagged commit is an ancestor of `origin/main`;
   - tests and lighting invariants pass;
   - the version is not already on npm.

   It then publishes with npm trusted publishing / provenance.

Do **not** push release tags from a feature branch. The workflow rejects tags
whose commit is not on `main`, but keeping that discipline avoids accidental
npm publishes and confusing tag refs.

## Branch protection

Configure these GitHub settings for `main` (Settings → Branches / Rulesets):

- require a pull request before merging;
- require the CI test matrix and `client bundle in sync` checks;
- require branches to be up to date before merging;
- disallow force pushes and branch deletion.

Restrict creation/update/deletion of `v*` tags with a tag ruleset so only the
maintainer (or the release flow) can create release tags.
