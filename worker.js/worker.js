const TABLE = "app_state";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function base64url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

let keyCache;
async function accessKeys(teamDomain) {
  if (!keyCache || keyCache.expires < Date.now()) {
    const response = await fetch(`${teamDomain}/cdn-cgi/access/certs`);
    if (!response.ok) throw new Error("Could not load Cloudflare Access keys");
    keyCache = { keys: (await response.json()).keys, expires: Date.now() + 300_000 };
  }
  return keyCache.keys;
}

async function authorized(request, env) {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return false;
  const teamDomain = env.ACCESS_TEAM_DOMAIN.replace(/\/$/, "");
  try {
    const teamUrl = new URL(teamDomain);
    if (teamUrl.protocol !== "https:" || !teamUrl.hostname.endsWith(".cloudflareaccess.com")) return false;
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!token) return false;
    const [headerPart, payloadPart, signaturePart] = token.split(".");
    const header = JSON.parse(new TextDecoder().decode(base64url(headerPart)));
    const claims = JSON.parse(new TextDecoder().decode(base64url(payloadPart)));
    if (header.alg !== "RS256" || claims.iss !== teamDomain || ![].concat(claims.aud || []).includes(env.ACCESS_AUD)) return false;
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(claims.exp) || claims.exp <= now || (claims.nbf && claims.nbf > now)) return false;
    const jwk = (await accessKeys(teamDomain)).find((key) => key.kid === header.kid && key.kty === "RSA");
    if (!jwk) return false;
    const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, base64url(signaturePart), new TextEncoder().encode(`${headerPart}.${payloadPart}`));
  } catch {
    return false;
  }
}

function validState(state) {
  if (!state || typeof state !== "object" || !Array.isArray(state.categories) || !Array.isArray(state.expenses) || !Array.isArray(state.incomes) || !Array.isArray(state.investments)) return false;
  try { return JSON.stringify(state).length <= 2_000_000; } catch { return false; }
}

async function handleState(request, env) {
  if (!await authorized(request, env)) return json({ error: "Acesso negado. Configure o Cloudflare Access." }, 403);
  if (!env.DB) return json({ error: "Banco D1 não configurado." }, 503);

  if (request.method === "GET") {
    const row = await env.DB.prepare(`SELECT payload FROM ${TABLE} WHERE id = 1`).first();
    return json({ state: row ? JSON.parse(row.payload) : null });
  }
  if (request.method !== "POST" && request.method !== "PUT") return json({ error: "Método não permitido." }, 405);

  const bodyText = await request.text();
  if (bodyText.length > 2_000_000) return json({ error: "Dados muito grandes." }, 413);
  let body;
  try { body = JSON.parse(bodyText); } catch { return json({ error: "JSON inválido." }, 400); }
  if (!validState(body?.state)) return json({ error: "Formato de dados inválido." }, 400);

  if (request.method === "POST") {
    const result = await env.DB.prepare(`INSERT OR IGNORE INTO ${TABLE} (id, payload, updated_at) VALUES (1, ?, CURRENT_TIMESTAMP)`)
      .bind(JSON.stringify(body.state)).run();
    return result.meta.changes ? json({ saved: true, migrated: true }) : json({ error: "Já existe um histórico online." }, 409);
  }

  const result = await env.DB.prepare(`UPDATE ${TABLE} SET payload = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1`)
    .bind(JSON.stringify(body.state)).run();
  if (!result.meta.changes) return json({ error: "Faça a migração inicial do histórico." }, 409);
  return json({ saved: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/state") return handleState(request, env);
    return env.ASSETS.fetch(request);
  },
};

