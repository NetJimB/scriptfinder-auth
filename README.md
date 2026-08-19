# ScriptFinder Auth Worker

Cloudflare Worker that gates the ScriptFinder page behind GitHub OAuth login,
restricted to a single allowed GitHub username (`NetJimb`).

## How it works

- Every request to the Worker checks for a signed session cookie.
- No valid cookie -> redirect to GitHub's OAuth login screen.
- GitHub redirects back to `/callback` with a code; the Worker exchanges it
  for an access token, looks up the logged-in GitHub username, and checks it
  against `ALLOWED_GITHUB_LOGIN` in `wrangler.jsonc`.
- If it matches, the Worker signs a session cookie (HMAC-SHA256, no external
  storage needed) and serves the ScriptFinder page by fetching
  `ScriptFinder/index.html` directly from the private `SCRIPTS_REPO` repo via
  the GitHub API (same `GITHUB_SCRIPTS_TOKEN` used for the live scan below) —
  no GitHub Pages site involved.
- If it doesn't match, the request gets a 403.
- `/logout` clears the session cookie.

## Files

- `wrangler.jsonc` — Worker config. `ALLOWED_GITHUB_LOGIN` and `SCRIPTS_REPO`
  live here as plain vars (not secret).
- `src/index.js` — all the Worker logic (OAuth flow, session signing, page
  fetch + live scan of `SCRIPTS_REPO`).

## Progress so far

- [x] Worker code written (`src/index.js`)
- [x] Config written (`wrangler.jsonc`)
- [x] GitHub OAuth App created and registered
- [x] Client ID + Client secret set as Worker secrets
- [x] Wrangler installed, logged in, deployed
- [x] Tested end-to-end in a private/incognito window — working
- [x] `scriptfinder.html` published to github.com/NetJimb/scriptfinder as `index.html`, Pages live
- [x] Added `/api/scripts` live-scan endpoint (Worker) + "Refresh from GitHub" button (page)
- [x] Moved the page itself into `ScriptFinder/index.html` in the private
      `SCRIPTS_REPO` repo; the Worker fetches it via the GitHub API instead
      of proxying a separate public GitHub Pages site — retired `ORIGIN_URL`
      and the `netjimb.github.io/scriptfinder` Pages repo
- [ ] Push the updated `index.js` and `wrangler.jsonc` and redeploy

## What the live-scan feature does

Instead of hand-editing a static script list, the page now asks the Worker's
`/api/scripts` endpoint to scan `github.com/NetJimb/scripts` on demand:

- Every `.ps1` file in the repo is picked up automatically.
- **Category** = the file's top-level folder in the repo (e.g. `/AWS/...` → "AWS").
  Files at the repo root are grouped under "General".
- **Description** = the `.SYNOPSIS` line(s) from the script's PowerShell
  comment-based help block (a `<# ... .SYNOPSIS ... #>` header). Scripts
  without one just get a blank description — still listed, just no blurb.
- **Link** = the GitHub blob URL for that file.
- Results are cached at the edge for 5 minutes; the page's "Refresh from
  GitHub" button (in the ⋯ settings sheet) bypasses that cache for an
  on-demand rescan.
- The page loads this automatically on open. If `/api/scripts` isn't
  reachable, it silently falls back to the placeholder data baked into the
  page.

## Redeploying after this update

```powershell
cd scriptfinder-auth
wrangler deploy
```

Both the page (`ScriptFinder/index.html`) and the live scan read from the
same private `SCRIPTS_REPO` repo, so pushing changes to that repo's `main`
branch is enough — the Worker always fetches the current committed version
(subject to the 5-minute `/api/scripts` edge cache; the page itself is not
cached, so `ScriptFinder/index.html` edits are live immediately).

## Remaining setup (from a terminal in this folder)

```powershell
npm install -g wrangler
wrangler login

wrangler secret put GITHUB_CLIENT_ID
wrangler secret put GITHUB_CLIENT_SECRET
wrangler secret put SESSION_SECRET
wrangler secret put GITHUB_SCRIPTS_TOKEN
# GITHUB_SCRIPTS_TOKEN needs "Contents: Read-only" access to SCRIPTS_REPO
# (fine-grained PAT), since that repo is private.
# Generate a random SESSION_SECRET value with:
# -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | % {[char]$_})

wrangler deploy
```

Then visit `https://scriptfinder-auth.<your-subdomain>.workers.dev` in a
private window — you should be sent through GitHub login and only reach
ScriptFinder after authorizing as `NetJimb`.

## Notes / things to keep in mind

- Find your Workers subdomain in the Cloudflare dashboard under
  **Workers & Pages > Overview** before creating the GitHub OAuth App, so the
  callback URL is correct on the first try.
- Session cookies last 12 hours (`SESSION_TTL_SECONDS` in `src/index.js`).
- The page is served entirely through the Worker now (fetched from the
  private repo on each request, not cached) — there's no separate public
  URL for it to leak the way the old GitHub Pages site could. The old
  `netjimb.github.io/scriptfinder` Pages site and its source repo
  (`github.com/NetJimb/scriptfinder`) are no longer used and can be retired.
- If ScriptFinder's page path within `SCRIPTS_REPO` changes, update
  `SCRIPTFINDER_PAGE_PATH` in `src/index.js`.
