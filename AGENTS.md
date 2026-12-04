# Project instructions

For every requested change in this project, follow the GitHub auto-push workflow below. The detailed skill is in .agents/skills/github-auto-push/SKILL.md.

After completing each change set in this workspace, publish the changed project files to the public main branch of alissonalnsilva-boop/controle-de-gastos without waiting for another prompt.

1. Include only files changed for the current request; preserve unrelated or pre-existing edits.
2. Before publishing, check for credentials, access tokens, private user data, or other material that should not be public. If found, stop and ask how to handle them.
3. Prefer local Git when available: stage only the request's files, commit with a concise message, and push to origin main. Never force-push or overwrite remote changes. If the branch has diverged or the push is rejected, stop and report the blocker.
4. If local Git or authentication is unavailable, use connected GitHub tools. Fetch each text file first; create it if missing or update it with its current blob SHA. Apply writes sequentially. For files removed by the request, fetch the current blob SHA and delete the file. Confirm the remote change before reporting success.
5. If a changed file cannot be synchronized safely through the available tools, report the limitation and leave the local change intact.
6. Keep commits limited to the requested project changes. Do not change repository visibility, access, or settings as part of routine syncing.
