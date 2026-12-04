const TABLE = "app_state";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function validState(state) {
  if (!state || typeof state !== "object" || !Array.isArray(state.categories) || !Array.isArray(state.expenses) || !Array.isArray(state.incomes) || !Array.isArray(state.investments)) return false;
  try { return JSON.stringify(state).length <= 2_000_000; } catch { return false; }
}

async function handleState(request, env) {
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

