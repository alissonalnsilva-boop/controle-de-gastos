const encoder = new TextEncoder();
const decoder = new TextDecoder();
const AUTH_COOKIE = "__Host-controle-gastos";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_LIMIT = 8;
const failedLogins = new Map();

function authConfigured(env) {
  return typeof env.SITE_PASSWORD === "string" && env.SITE_PASSWORD.length >= 12 &&
    typeof env.AUTH_SESSION_SECRET === "string" && env.AUTH_SESSION_SECRET.length >= 32;
}

function safeNext(value, origin) {
  try {
    const target = new URL(value || "/", origin);
    if (target.origin !== origin || target.pathname.startsWith("/__auth/") || target.pathname.startsWith("/api/")) return "/";
    return target.pathname + target.search + target.hash;
  } catch {
    return "/";
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  })[char]);
}

function loginPage(next = "/", message = "", status = 200, setupRequired = false) {
  const notice = setupRequired
    ? "O bloqueio por senha ainda precisa ser configurado no Cloudflare."
    : message;
  const form = setupRequired ? "" : `<form action="/__auth/login" method="post">
      <input type="hidden" name="next" value="${escapeHtml(next)}">
      <label for="password">Senha</label>
      <input id="password" name="password" type="password" required minlength="12" maxlength="1024" autocomplete="current-password" autofocus>
      <button type="submit">Entrar</button>
    </form>`;
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#176b50"><title>Acesso protegido · Controle de gastos</title><style>
    *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#f4f7f5;color:#17231f;font:16px Inter,system-ui,-apple-system,"Segoe UI",sans-serif}.card{width:min(100%,380px);padding:28px;background:white;border:1px solid #e5ebe7;border-radius:18px;box-shadow:0 8px 30px #173e2b10}.brand{display:flex;align-items:center;gap:12px;margin-bottom:24px}.mark{width:42px;height:42px;border-radius:13px;background:#176b50;color:white;display:grid;place-items:center;font-weight:700;font-size:20px}.brand h1{font-size:18px;margin:0}.brand p{margin:4px 0 0;color:#738078;font-size:13px}label{display:block;margin-bottom:7px;font-size:13px;font-weight:650;color:#53635a}input{width:100%;padding:12px;border:1px solid #dce5df;border-radius:9px;font:inherit}input:focus{outline:3px solid #31836522;border-color:#318365}button{width:100%;margin-top:14px;padding:12px;border:0;border-radius:9px;background:#176b50;color:white;font:inherit;font-weight:700;cursor:pointer}.message{min-height:22px;margin:0 0 12px;color:#bd4545;font-size:13px;line-height:1.45}
    </style></head><body><main class="card"><header class="brand"><span class="mark">−</span><div><h1>Controle de gastos</h1><p>Acesso protegido por senha</p></div></header><p class="message" role="status">${escapeHtml(notice)}</p>${form}</main><script>
    if("serviceWorker" in navigator) navigator.serviceWorker.getRegistrations().then(items=>Promise.all(items.map(item=>item.unregister())));
    if("caches" in window) caches.keys().then(keys=>Promise.all(keys.filter(key=>key.startsWith("controle-gastos-")).map(key=>caches.delete(key))));
    </script></body></html>`;
  return new Response(html, { status, headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store, private",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  } });
}

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function createSession(secret, password) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const nonce = base64Url(crypto.getRandomValues(new Uint8Array(16)));
  const payload = `${expires}.${nonce}`;
  const key = await crypto.subtle.importKey("raw", encoder.encode(`${secret}\0${password}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return `${base64Url(encoder.encode(payload))}.${base64Url(signature)}`;
}

function cookieValue(request, name) {
  const cookies = request.headers.get("Cookie") || "";
  for (const part of cookies.split(";")) {
    const separator = part.indexOf("=");
    if (separator >= 0 && part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

async function validSession(request, secret, password) {
  try {
    const [encodedPayload, encodedSignature, extra] = cookieValue(request, AUTH_COOKIE).split(".");
    if (!encodedPayload || !encodedSignature || extra !== undefined) return false;
    const payload = decoder.decode(fromBase64Url(encodedPayload));
    const match = /^(\d{10,})\.([A-Za-z0-9_-]{20,})$/.exec(payload);
    if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
    const key = await crypto.subtle.importKey("raw", encoder.encode(`${secret}\0${password}`), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("HMAC", key, fromBase64Url(encodedSignature), encoder.encode(payload));
  } catch {
    return false;
  }
}

function clientKey(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

function loginRateLimited(request) {
  const state = failedLogins.get(clientKey(request));
  if (!state) return false;
  if (state.blockedUntil > Date.now()) return true;
  if (state.startedAt + LOGIN_WINDOW_MS <= Date.now()) failedLogins.delete(clientKey(request));
  return false;
}

function recordFailedLogin(request) {
  const now = Date.now();
  const key = clientKey(request);
  const previous = failedLogins.get(key);
  const state = previous && previous.startedAt + LOGIN_WINDOW_MS > now
    ? previous
    : { count: 0, startedAt: now, blockedUntil: 0 };
  state.count++;
  if (state.count >= LOGIN_LIMIT) state.blockedUntil = now + LOGIN_WINDOW_MS;
  failedLogins.set(key, state);
  if (failedLogins.size > 1000) {
    for (const [client, attempt] of failedLogins) {
      if (attempt.startedAt + LOGIN_WINDOW_MS <= now && attempt.blockedUntil <= now) failedLogins.delete(client);
    }
  }
}

function sameBytes(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

async function passwordMatches(candidate, expected) {
  const [candidateDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return sameBytes(new Uint8Array(candidateDigest), new Uint8Array(expectedDigest));
}

function sameOriginPost(request) {
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite === "cross-site") return false;
  if (fetchSite === "same-origin") return true;

  const origin = request.headers.get("Origin");
  const requestUrl = new URL(request.url);
  let originMatchesHost = !origin;
  if (origin) {
    try {
      const originUrl = new URL(origin);
      originMatchesHost = origin === originUrl.origin && originUrl.host.toLowerCase() === requestUrl.host.toLowerCase() &&
        (originUrl.protocol === "https:" || originUrl.protocol === requestUrl.protocol);
    } catch {
      originMatchesHost = false;
    }
  }
  return originMatchesHost && request.headers.get("Sec-Fetch-Site") !== "cross-site";
}

async function handleLogin(request, env, url) {
  if (!authConfigured(env)) return loginPage("/", "", 503, true);
  const next = safeNext(url.searchParams.get("next"), url.origin);
  if (request.method === "GET") {
    if (await validSession(request, env.AUTH_SESSION_SECRET, env.SITE_PASSWORD)) return Response.redirect(new URL("/", url), 303);
    return loginPage(next);
  }
  if (request.method !== "POST") return new Response("MÃ©todo nÃ£o permitido.", { status: 405, headers: { "Allow": "GET, POST", "Cache-Control": "no-store" } });
  if (!sameOriginPost(request)) return new Response("Origem nÃ£o permitida.", { status: 403, headers: { "Cache-Control": "no-store" } });
  if (loginRateLimited(request)) return loginPage(next, "Muitas tentativas. Aguarde 15 minutos e tente novamente.", 429);

  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 4096) return loginPage(next, "NÃ£o foi possÃ­vel validar a senha.", 400);
  const body = await request.text();
  if (body.length > 4096) return loginPage(next, "NÃ£o foi possÃ­vel validar a senha.", 400);
  const fields = new URLSearchParams(body);
  const password = fields.get("password") || "";
  if (password.length > 1024 || !await passwordMatches(password, env.SITE_PASSWORD)) {
    recordFailedLogin(request);
    return loginPage(next, "Senha incorreta. Tente novamente.", 401);
  }

  failedLogins.delete(clientKey(request));
  const session = await createSession(env.AUTH_SESSION_SECRET, env.SITE_PASSWORD);
  return new Response(null, { status: 303, headers: {
    "Location": safeNext(fields.get("next"), url.origin),
    "Set-Cookie": `${AUTH_COOKIE}=${session}; Max-Age=${SESSION_SECONDS}; Path=/; Secure; HttpOnly; SameSite=Strict`,
    "Cache-Control": "no-store",
  } });
}

function handleLogout(request, url) {
  if (request.method !== "POST") return new Response("MÃ©todo nÃ£o permitido.", { status: 405, headers: { "Allow": "POST", "Cache-Control": "no-store" } });
  if (!sameOriginPost(request)) return new Response("Origem nÃ£o permitida.", { status: 403, headers: { "Cache-Control": "no-store" } });
  return new Response(null, { status: 303, headers: {
    "Location": new URL("/", url),
    "Set-Cookie": `${AUTH_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict`,
    "Cache-Control": "no-store",
  } });
}

function noStore(response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

async function revision(payload) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(payload));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function validState(state) {
  const text = value => typeof value === "string";
  const amount = value => Number.isFinite(value) && value >= 0;
  const transaction = row => text(row.description) && amount(row.value) &&
    text(row.date) && /^\d{4}-\d{2}-\d{2}$/.test(row.date);
  const rows = (key, valid) => Array.isArray(state[key]) && state[key].every(row =>
    row && (Number.isFinite(row.id) || (text(row.id) && row.id.length > 0)) && valid(row));
  return state && rows("categories", row => text(row.name) && amount(row.limit)) &&
    rows("expenses", row => transaction(row) && text(row.category)) &&
    rows("incomes", transaction) && rows("investments", transaction);
}

async function handleState(request, env) {
  if (!env.DB) return json({ error: "Sincronização indisponível." }, 503);

  const read = () => env.DB.prepare("SELECT payload FROM app_state WHERE id = 1").first();
  if (request.method === "GET") {
    const row = await read();
    return json(row ? { state: JSON.parse(row.payload), revision: await revision(row.payload) } :
      { state: null, revision: null });
  }
  if (request.method !== "PUT") return json({ error: "Método não permitido." }, 405);
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) {
    return json({ error: "Origem não permitida." }, 403);
  }
  const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json") return json({ error: "Envie dados em JSON." }, 415);

  const bodyText = await request.text();
  if (bodyText.length > 2_000_000) return json({ error: "Dados muito grandes." }, 413);
  let body;
  try { body = JSON.parse(bodyText); } catch { return json({ error: "JSON inválido." }, 400); }
  if (!validState(body?.state) || !(body.revision === null || /^[a-f0-9]{64}$/.test(body.revision))) {
    return json({ error: "Formato de dados inválido." }, 400);
  }

  const row = await read();
  const current = row ? await revision(row.payload) : null;
  if (current !== body.revision) return json({ error: "O histórico foi atualizado." }, 409);
  const payload = JSON.stringify(body.state);
  const statement = row
    ? env.DB.prepare("UPDATE app_state SET payload = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1 AND payload = ?").bind(payload, row.payload)
    : env.DB.prepare("INSERT OR IGNORE INTO app_state (id, payload, updated_at) VALUES (1, ?, CURRENT_TIMESTAMP)").bind(payload);
  const result = await statement.run();
  if (!result.meta.changes) return json({ error: "O histórico foi atualizado." }, 409);
  return json({ saved: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/__auth/login") return handleLogin(request, env, url);
    if (url.pathname === "/__auth/logout") return handleLogout(request, url);
    if (!authConfigured(env)) return loginPage("/", "", 503, true);
    if (!await validSession(request, env.AUTH_SESSION_SECRET, env.SITE_PASSWORD)) {
      if (url.pathname.startsWith("/api/")) return json({ error: "Autentique-se para continuar." }, 401);
      return loginPage(url.pathname + url.search, "", 401);
    }
    if (url.pathname === "/api/state") return noStore(await handleState(request, env));
    return noStore(await env.ASSETS.fetch(request));
  },
};
