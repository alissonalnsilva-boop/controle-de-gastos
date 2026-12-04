const collections = ["categories", "expenses", "incomes", "investments"];
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function mergeState(base, local, remote) {
  const next = structuredClone(remote);
  for (const key of collections) {
    const before = new Map(base[key].map(row => [row.id, row]));
    const after = new Map(local[key].map(row => [row.id, row]));
    const shared = new Map(next[key].map(row => [row.id, row]));
    for (const id of before.keys()) {
      if (!after.has(id)) shared.delete(id);
    }
    for (const [id, row] of after) {
      const old = before.get(id);
      const current = shared.get(id);
      if (!old) {
        if (!current) shared.set(id, row);
      } else if (current && !same(old, row)) {
        for (const [field, value] of Object.entries(row)) {
          if (!same(old[field], value)) current[field] = value;
        }
      }
    }
    next[key] = [...shared.values()];
  }
  // Expenses can be added from a device that still displays an earlier name.
  const previousCategories = [...base.categories, ...local.categories, ...remote.categories];
  for (const category of next.categories) {
    const formerNames = previousCategories.filter(row => row.id === category.id).map(row => row.name);
    for (const expense of next.expenses) {
      if (formerNames.includes(expense.category)) expense.category = category.name;
    }
  }
  return next;
}

function hasHistory(state) {
  return state.expenses.length || state.incomes.length || state.investments.length ||
    state.categories.some(category => category.limit > 0);
}

export function connectSync({ read, update, status }) {
  const storageKey = "controle-de-gastos-sync";
  const tokenKey = "controle-de-gastos-sync-key";
  let key = sessionStorage.getItem(tokenKey) || "";
  let saved;
  try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch {}
  let base = saved?.base;
  let originalLocalHistory = saved?.originalLocalHistory || false;
  let running = false;
  if (saved?.state) update(saved.state);

  function cache() {
    if (base) localStorage.setItem(storageKey, JSON.stringify({
      base, state: read(), originalLocalHistory,
    }));
  }

  async function request(method, data) {
    const headers = { Authorization: "Bearer " + key };
    if (data) headers["Content-Type"] = "application/json";
    return fetch("/api/state", {
      method, headers, cache: "no-store", body: data ? JSON.stringify(data) : undefined,
    });
  }

  async function refresh() {
    if (!key || running) return;
    running = true;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = await request("GET");
        if (response.status === 401) {
          key = "";
          sessionStorage.removeItem(tokenKey);
          status("Chave de sincronização inválida.");
          return;
        }
        if (!response.ok) throw new Error("GET " + response.status);
        const { state: remote, revision } = await response.json();
        const local = structuredClone(read());
        if (!remote && base) {
          status("Histórico online indisponível. Seus dados locais foram preservados.");
          return;
        }
        if (!remote && !hasHistory(local)) {
          status("Aguardando o primeiro lançamento ou a conexão do dispositivo com o histórico.");
          return;
        }
        const candidate = remote ? (base ? mergeState(base, local, remote) : remote) : local;
        if (!same(candidate, remote)) {
          const result = await request("PUT", { state: candidate, revision });
          if (result.status === 409) continue;
          if (!result.ok) throw new Error("PUT " + result.status);
        }
        if (!base && remote && !same(local, remote) && hasHistory(local)) {
          originalLocalHistory = true;
        }
        base = structuredClone(candidate);
        const current = read();
        const next = same(local, current) ? candidate : mergeState(local, current, candidate);
        if (!same(current, next)) update(next);
        cache();
        status(originalLocalHistory
          ? "Sincronizado. O histórico anterior deste navegador foi preservado em uma cópia local."
          : "Sincronizado entre dispositivos.");
        return;
      }
      status("O histórico mudou durante o envio. Tentando novamente em instantes.");
    } catch {
      status("Sincronização pendente. Tentaremos novamente em instantes.");
    } finally {
      running = false;
    }
  }

  setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
  window.addEventListener("online", refresh);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
  void refresh();

  return {
    enter(value) {
      if (running) return;
      key = value.trim();
      sessionStorage.setItem(tokenKey, key);
      status("Conectando à sincronização…");
      void refresh();
    },
    save() {
      cache();
      void refresh();
      return Boolean(base);
    },
  };
}
