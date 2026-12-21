# Resource Rules Maintenance

Unless the user explicitly requests a repair, only inspect and report; do not edit rule files.

## Source of truth

- Edit `rules/**/*.ori.json` as the canonical rule source.
- Treat the matching `rules/**/*.json` as a generated encrypted artifact.
- Do not hand-edit generated encrypted JSON to implement a fix.
- `.ori.json` files are ignored by Git in this repository.

## Audit and repair workflow

1. Run `node scripts/audit-rules.mjs` before making changes.
2. Report failures and warnings with category, ID, name, and concrete evidence.
3. Treat CAPTCHA, login, region restrictions, proxy errors, and transient timeouts as blocked or unknown unless reproduced as a deterministic defect.
4. Modify only source IDs explicitly approved by the user.
5. Before editing, compare the current `.ori.json` version with the version in the tracked encrypted artifact at Git HEAD:

   ```bash
   git show HEAD:rules/<category>/<id>.json | jq -r '.version'
   jq -r '.version' rules/<category>/<id>.ori.json
   ```

   If the versions already differ, the working tree already contains a version bump; preserve it and do not bump again. If they are equal, increment the patch version exactly once for this repair.
6. After changing an `.ori.json`, regenerate the encrypted artifact with `node encrypt/encrypt-rule.js <category> <id>`.
7. Verify the artifact decrypts to content equivalent to its `.ori.json` when the app private key is available. Never print private keys or credentials.
8. Run `node scripts/build-index.js` when source metadata or version changed, and inspect its output because it can report errors without a non-zero exit code.
9. Run `node scripts/audit-rules.mjs` again after repairs.

Do not bump versions for audit-only work. Do not commit, push, publish, or modify the consuming app unless separately requested.
