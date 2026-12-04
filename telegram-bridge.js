(() => {
  const endpoint = 'http://127.0.0.1:8765';
  const button = document.getElementById('telegramConnect');
  const status = document.getElementById('telegramStatus');
  const pairing = document.getElementById('telegramPairing');
  let polling = false;

  async function request(path, options = {}) {
    return fetch(endpoint + path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      cache: 'no-store',
    });
  }

  async function syncCategories() {
    const categories = state.categories.map(category => ({ name: category.name, limit: Number(category.limit) || 0 }));
    const response = await request('/api/categories', { method: 'POST', body: JSON.stringify({ categories }) });
    if (!response.ok) throw new Error('Não foi possível sincronizar as categorias.');
  }

  async function importExpenses() {
    const response = await request('/api/incoming');
    if (!response.ok) throw new Error('Não foi possível consultar as mensagens.');
    const items = await response.json();
    const accepted = [];
    for (const item of items) {
      if (!item || !item.id || !(Number(item.value) > 0)) continue;
      if (!window.importTelegramExpense(item)) {
        status.textContent = 'Categoria recebida não existe no app; atualize a conexão';
        continue;
      }
      accepted.push(String(item.id));
    }
    if (accepted.length) {
      await request('/api/ack', { method: 'POST', body: JSON.stringify({ ids: accepted }) });
      status.textContent = 'Conectado · gastos salvos neste computador';
    }
  }

  async function connect() {
    if (polling) return;
    button.disabled = true;
    status.textContent = 'Conectando…';
    try {
      const healthResponse = await request('/api/health');
      const health = await healthResponse.json();
      if (!health.configured) {
        const token = window.prompt('Cole o token do seu bot (BotFather). Ele será guardado somente neste computador:');
        if (!token) { status.textContent = 'Configuração cancelada'; return; }
        const configured = await request('/api/config', { method: 'POST', body: JSON.stringify({ token: token.trim() }) });
        if (!configured.ok) throw new Error('Token inválido ou não foi possível guardá-lo localmente.');
      }
      await syncCategories();
      polling = true;
      await importExpenses();
      status.textContent = health.paired ? 'Conectado · aguardando mensagens do grupo' : 'Conectado · aguardando pareamento';
      pairing.hidden = Boolean(health.paired);
      pairing.textContent = health.paired ? '' : `No grupo privado, envie /start ${health.pairingCode} para parear este computador.`;
      setInterval(async () => {
        if (!polling) return;
        try {
          await syncCategories();
          await importExpenses();
          const currentHealth = await (await request('/api/health')).json();
          if (currentHealth.paired) {
            status.textContent = 'Conectado · grupo pareado e aguardando mensagens';
            pairing.hidden = true;
          }
        } catch {
          status.textContent = 'Servidor local desconectado';
          polling = false;
        }
      }, 2500);
    } catch {
      status.textContent = 'Inicie iniciar-telegram.ps1 e tente novamente';
    } finally {
      button.disabled = false;
    }
  }

  button.addEventListener('click', connect);
})();
