# Release policy

Whenever you push new changes, include a minor version bump in the push. Use the latest published stable GitHub release as the baseline, increment the middle number, and reset the patch number to zero (for example, `0.9.1` → `0.10.0`).

- Update `package.json` and both root version fields in `package-lock.json` before committing. Run the relevant checks.
- After pushing to `main`, tag the exact pushed commit with the new version (no `v` prefix) and publish a GitHub release with a short summary of the changes. Verify the release and tag point to that commit.
- When retrying the same push or completing a partially published release, reuse the version already assigned to those changes.
