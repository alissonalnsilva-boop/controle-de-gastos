const encoder = new TextEncoder();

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
    if (new URL(request.url).pathname === "/api/state") return handleState(request, env);
    return env.ASSETS.fetch(request);
  },
};
