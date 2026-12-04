---
name: github-auto-push
description: Automatically commit and publish completed changes from this project to its GitHub repository.
---

# Publish project changes to GitHub

This project is hosted in the public repository https://github.com/alissonalnsilva-boop/controle-de-gastos. The user has authorized automatically publishing project changes there.

After each completed change set in this workspace, sync the changed files to the repository's main branch and tell the user what was published. Do not wait for a separate prompt to commit or push.

## Workflow

1. Identify the files changed for the current request. Preserve unrelated or pre-existing edits; do not include them in the sync.
2. Before publishing, inspect the change for credentials, access tokens, private user data, or other material that should not be public. If any are present, stop and ask the user how to handle them.
3. Prefer local Git when available: stage only the request's files, create a concise commit, and push to origin main. Never force-push or overwrite remote changes. If the branch has diverged or a push is rejected, stop and report the blocker.
4. If local Git or its remote authentication is unavailable, use the connected GitHub tools for this repository. For each changed text file, fetch the current file first; create it if it does not exist, otherwise update it using its current blob SHA. Apply writes sequentially so each commit builds on the latest main. For files removed by the request, fetch the current blob SHA and delete the file. Do not claim success until the remote changes are confirmed.
5. If a changed file cannot be safely synchronized through the available GitHub tools (for example, a binary file), report that limitation and leave the local change intact.

Use a commit message that describes the actual change. Keep publication limited to the project's requested changes; do not change repository visibility, access, or settings as part of routine syncing.
