---
name: github-actions-pinning
description: Pin GitHub Actions to immutable full-length commit SHAs with a trailing version comment. Use when creating, editing, or reviewing files under .github/workflows/, when adding or changing any `uses:` reference, or when the user mentions action pinning, workflow supply-chain security, or `@vN` tag references.
---

# Pinning GitHub Actions

Every `uses:` reference to a third-party action or reusable workflow must point
at a full-length commit SHA, never a mutable tag or branch. Put a comment with
the human-readable version next to the SHA so the pin is reviewable.

```yaml
- uses: actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd # v6.0.2
```

- Never use `@v4`, `@v4.2.2`, `@main`, or any other moving ref.
- The comment is the release version, prefixed `# vX.Y.Z` (match the action's
  own tagging scheme).
- First-party reusable workflows are pinned the same way.

## Resolving a SHA

Given `OWNER/REPO` and a target version, resolve the tag to a commit SHA via the
GitHub API. Prefer the latest release tag; fall back to tags if the action has
no releases.

```bash
# 1. Latest release tag (falls back to tags if this 404s or is empty)
tag=$(curl -sf https://api.github.com/repos/OWNER/REPO/releases/latest | jq -r '.tag_name')

# 2. Resolve tag -> SHA
ref=$(curl -sf "https://api.github.com/repos/OWNER/REPO/git/ref/tags/$tag")

# 3a. Lightweight tag: the ref already points at the commit
sha=$(echo "$ref" | jq -r 'if .object.type == "commit" then .object.sha else empty end')

# 3b. Annotated tag: dereference the tag object to reach the commit
if [ -z "$sha" ]; then
  tagobj=$(echo "$ref" | jq -r '.object.sha')
  sha=$(curl -sf "https://api.github.com/repos/OWNER/REPO/git/tags/$tagobj" | jq -r '.object.sha')
fi

echo "uses: OWNER/REPO@$sha # $tag"
```

Notes:

- Annotated tags return `"object": { "type": "tag", ... }` from `/git/ref/tags/`
  and must be dereferenced through `/git/tags/<sha>`; lightweight tags return
  `"type": "commit"` directly.
- Rate limits: unauthenticated calls allow 60 requests/hour. If needed, pass
  `-H "Authorization: Bearer $GITHUB_TOKEN"`.
- Verify the resolved SHA is 40 hex characters before writing it.

## When editing existing workflows

- Replace every bare tag reference you touch with its pinned SHA.
- Do not silently change the version: preserve the existing version's comment
  (`# v6.0.2`) unless the user asked to upgrade.
- Leave Dependabot-managed updates alone to rewrite pins; if a `# vX.Y.Z`
  comment conflicts with the SHA, trust the SHA and flag the mismatch.
