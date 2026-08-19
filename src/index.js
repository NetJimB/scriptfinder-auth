// ScriptFinder Auth Worker
// Gates access to a GitHub Pages site behind GitHub OAuth login,
// restricted to a single allowed GitHub username.

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";

const COOKIE_NAME = "sf_session";
const STATE_COOKIE_NAME = "sf_state";
const SESSION_TTL_SECONDS = 60 * 60 * 12; // 12 hours

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/callback") {
      return handleCallback(url, request, env);
    }

    if (url.pathname === "/logout") {
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/",
          "Set-Cookie": `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; Max-Age=0; SameSite=Lax`,
        },
      });
    }

    const session = await getValidSession(request, env);
    if (!session) {
      return redirectToGitHub(url, env);
    }

    if (url.pathname === "/api/scripts") {
      return handleApiScripts(url, env);
    }

    return proxyToOrigin(env);
  },
};

// --- Live repo scan: lists .ps1 files in the scripts repo, folder = category,
// PowerShell comment-based-help .SYNOPSIS = description. Cached for 5 minutes
// per Worker edge location; the page's Refresh button bypasses the cache. ---

const GITHUB_API = "https://api.github.com";

async function handleApiScripts(url, env) {
  const bypassCache = url.searchParams.get("refresh") === "1";
  const cache = caches.default;
  const cacheKey = new Request("https://scriptfinder-cache.internal/api/scripts");

  if (!bypassCache) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  try {
    const scripts = await scanRepo(env);
    const body = JSON.stringify({ scripts, updated: new Date().toISOString() });
    const response = new Response(body, {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
    });
    await cache.put(cacheKey, response.clone());
    return response;
  } catch (err) {
    return new Response(JSON.stringify({ error: "Failed to scan repo", detail: String(err) }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }
}

async function scanRepo(env) {
  const repo = env.SCRIPTS_REPO; // e.g. "NetJimB/PowerShell-Scripts"
  const ghHeaders = {
    "User-Agent": "ScriptFinder-Worker",
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${env.GITHUB_SCRIPTS_TOKEN}`,
  };

  const repoResp = await fetch(`${GITHUB_API}/repos/${repo}`, { headers: ghHeaders });
  if (!repoResp.ok) throw new Error(`Repo lookup failed: ${repoResp.status}`);
  const { default_branch: branch } = await repoResp.json();

  const treeResp = await fetch(`${GITHUB_API}/repos/${repo}/git/trees/${branch}?recursive=1`, {
    headers: ghHeaders,
  });
  if (!treeResp.ok) throw new Error(`Tree lookup failed: ${treeResp.status}`);
  const treeData = await treeResp.json();

  const ps1Files = (treeData.tree || []).filter(
    (item) => item.type === "blob" && item.path.toLowerCase().endsWith(".ps1")
  );

  // One GraphQL request fetches every file's content, instead of one REST
  // call per file — keeps this well under Cloudflare's subrequest limit
  // regardless of how many scripts are in the repo.
  const descriptions = await fetchAllSynopses(repo, branch, ps1Files, env);

  const scripts = ps1Files.map((file, i) => ({
    name: file.path.split("/").pop().replace(/\.ps1$/i, ""),
    category: file.path.includes("/") ? file.path.split("/")[0] : "General",
    description: descriptions[i] || "",
    url: `https://github.com/${repo}/blob/${branch}/${file.path}`,
  }));

  return scripts.sort((a, b) => a.name.localeCompare(b.name));
}

async function fetchAllSynopses(repo, branch, files, env) {
  if (files.length === 0) return [];
  const [owner, name] = repo.split("/");

  const fields = files
    .map((f, i) => `f${i}: object(expression: ${JSON.stringify(`${branch}:${f.path}`)}) { ... on Blob { text } }`)
    .join("\n");

  const query = `query {
    repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
      ${fields}
    }
  }`;

  const resp = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      "User-Agent": "ScriptFinder-Worker",
      Authorization: `Bearer ${env.GITHUB_SCRIPTS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query }),
  });

  if (!resp.ok) throw new Error(`GraphQL fetch failed: ${resp.status}`);
  const data = await resp.json();
  const repoData = data.data && data.data.repository;
  if (!repoData) return files.map(() => "");

  return files.map((f, i) => {
    const blob = repoData[`f${i}`];
    return blob && blob.text ? extractSynopsis(blob.text) : "";
  });
}

function extractSynopsis(scriptText) {
  const helpMatch = scriptText.match(/<#([\s\S]*?)#>/);
  if (!helpMatch) return "";
  const synopsisMatch = helpMatch[1].match(/\.SYNOPSIS\s*\r?\n([\s\S]*?)(\r?\n\s*\.\w+|\s*$)/i);
  if (!synopsisMatch) return "";
  return synopsisMatch[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(" ").trim();
}

function redirectToGitHub(url, env) {
  const state = crypto.randomUUID();
  const redirectUri = `${url.origin}/callback`;

  const authUrl = new URL(GITHUB_AUTHORIZE_URL);
  authUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "read:user");
  authUrl.searchParams.set("state", state);

  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl.toString(),
      "Set-Cookie": `${STATE_COOKIE_NAME}=${state}; Path=/; HttpOnly; Secure; Max-Age=600; SameSite=Lax`,
    },
  });
}

async function handleCallback(url, request, env) {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookies = parseCookies(request.headers.get("Cookie") || "");

  if (!code || !state || state !== cookies[STATE_COOKIE_NAME]) {
    return new Response("Invalid or expired login attempt. Go back and try again.", { status: 400 });
  }

  const tokenResp = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${url.origin}/callback`,
    }),
  });
  const tokenData = await tokenResp.json();

  if (!tokenData.access_token) {
    return new Response("GitHub authentication failed.", { status: 401 });
  }

  const userResp = await fetch(GITHUB_USER_URL, {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      "User-Agent": "ScriptFinder-Worker",
    },
  });
  const userData = await userResp.json();
  const login = userData.login;

  if (login.toLowerCase() !== env.ALLOWED_GITHUB_LOGIN.toLowerCase()) {
    return new Response("Access denied. This ScriptFinder instance is private.", { status: 403 });
  }

  const sessionCookie = await createSessionCookie(login, env);

  const headers = new Headers();
  headers.append("Location", "/");
  headers.append("Set-Cookie", sessionCookie);
  headers.append("Set-Cookie", `${STATE_COOKIE_NAME}=; Path=/; HttpOnly; Secure; Max-Age=0; SameSite=Lax`);

  return new Response(null, { status: 302, headers });
}

const SCRIPTFINDER_PAGE_PATH = "ScriptFinder/index.html";

async function proxyToOrigin(env) {
  const repo = env.SCRIPTS_REPO;
  const resp = await fetch(
    `${GITHUB_API}/repos/${repo}/contents/${SCRIPTFINDER_PAGE_PATH}`,
    {
      headers: {
        "User-Agent": "ScriptFinder-Worker",
        Authorization: `Bearer ${env.GITHUB_SCRIPTS_TOKEN}`,
        Accept: "application/vnd.github.raw+json",
      },
    }
  );

  if (!resp.ok) {
    return new Response(`ScriptFinder page not found in ${repo} at ${SCRIPTFINDER_PAGE_PATH}.`, {
      status: 502,
    });
  }

  return new Response(resp.body, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

// --- Session signing helpers (HMAC-SHA256, no external storage needed) ---

async function sign(data, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function createSessionCookie(login, env) {
  const expires = Date.now() + SESSION_TTL_SECONDS * 1000;
  const payload = `${login}.${expires}`;
  const sig = await sign(payload, env.SESSION_SECRET);
  const value = encodeURIComponent(`${payload}.${sig}`);
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; Max-Age=${SESSION_TTL_SECONDS}; SameSite=Lax`;
}

async function getValidSession(request, env) {
  const cookies = parseCookies(request.headers.get("Cookie") || "");
  const raw = cookies[COOKIE_NAME];
  if (!raw) return null;

  const parts = decodeURIComponent(raw).split(".");
  if (parts.length !== 3) return null;
  const [login, expires, sig] = parts;

  const expectedSig = await sign(`${login}.${expires}`, env.SESSION_SECRET);
  if (sig !== expectedSig) return null;
  if (Date.now() > Number(expires)) return null;
  if (login.toLowerCase() !== env.ALLOWED_GITHUB_LOGIN.toLowerCase()) return null;

  return { login };
}

function parseCookies(header) {
  const cookies = {};
  header.split(";").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx === -1) return;
    cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  });
  return cookies;
}