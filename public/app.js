const $ = (id) => document.getElementById(id);
const api = async (path, method = "GET", body) => {
  const r = await fetch("/api" + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "Falha na requisição");
  return data;
};

function showAuth(msg = "") {
  $("app").hidden = true;
  $("auth").hidden = false;
  $("auth-error").textContent = msg;
}

function showApp(user) {
  $("auth").hidden = true;
  $("app").hidden = false;
  $("who").textContent = user.username;
  $("pw-current").hidden = !user.hasPassword;
  $("pw-current").required = user.hasPassword;
  $("pw-btn").textContent = user.hasPassword ? "Alterar senha" : "Definir uma senha";
  $("admin").hidden = !user.isAdmin;
  if (user.isAdmin) loadAdmin();
  refreshQueue();
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("auth-error").textContent = "";
  try {
    const { user } = await api("/login", "POST", { username: $("username").value, password: $("password").value });
    $("password").value = "";
    showApp(user);
  } catch (err) {
    $("auth-error").textContent = err.message;
  }
});

$("pw-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/password", "POST", { current: $("pw-current").value, next: $("pw-new").value });
    $("pw-msg").textContent = "Senha salva.";
    $("pw-current").value = $("pw-new").value = "";
    const { user } = await api("/me");
    showApp(user);
  } catch (err) {
    $("pw-msg").textContent = err.message;
  }
});

$("logout").addEventListener("click", async () => {
  await api("/logout", "POST");
  location.href = "/";
});

$("dl-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("dl-error").textContent = "";
  $("dl-btn").disabled = true;
  try {
    await api("/jobs", "POST", { url: $("url").value });
    $("url").value = "";
    await refreshQueue();
  } catch (err) {
    $("dl-error").textContent = err.message;
  } finally {
    $("dl-btn").disabled = false;
  }
});

// ----- queue -----
const statusText = (j) => {
  switch (j.status) {
    case "checking": return "Verificando…";
    case "queued": return j.heavy ? "Na fila (arquivo grande: baixa sozinho)" : "Na fila";
    case "downloading": return `Baixando… ${Math.round(j.progress)}%`;
    case "converting": return "Convertendo para MP3…";
    case "done": return "Pronto";
    default: return j.error || "Falha no download";
  }
};

function renderJob(j) {
  const li = document.createElement("li");
  li.className = "job";
  const row = document.createElement("div");
  row.className = "row";
  const title = document.createElement("span");
  title.textContent = j.title || "Vídeo do YouTube";
  const actions = document.createElement("span");
  actions.className = "actions";
  if (j.status === "done") {
    const a = document.createElement("a");
    a.href = `/api/jobs/${j.id}/file`;
    a.download = j.filename;
    a.textContent = "Baixar";
    a.className = "btn";
    actions.append(a);
  }
  const active = !["done", "error"].includes(j.status);
  const del = document.createElement("button");
  del.textContent = active ? "Cancelar" : "Remover";
  del.onclick = async () => {
    del.disabled = true;
    try { await api("/jobs/" + j.id, "DELETE"); } catch (err) { $("dl-error").textContent = err.message; }
    refreshQueue();
  };
  actions.append(del);
  row.append(title, actions);

  const status = document.createElement("small");
  status.textContent = statusText(j);
  if (j.status === "error") status.className = "error";
  li.append(row, status);
  if (j.status === "downloading" || j.status === "converting") {
    const bar = document.createElement("div");
    bar.className = "bar";
    const fill = document.createElement("div");
    fill.id = "";
    fill.className = "fill";
    fill.style.width = (j.status === "converting" ? 100 : j.progress) + "%";
    bar.append(fill);
    li.append(bar);
  }
  return li;
}

async function refreshQueue() {
  try {
    const { jobs, heavyMinutes } = await api("/jobs");
    $("queue").replaceChildren(...jobs.map(renderJob));
    $("queue-hint").textContent = jobs.length
      ? `Vídeos com mais de ${heavyMinutes} min são considerados grandes e baixam um de cada vez. Arquivos prontos ficam disponíveis por 30 min.`
      : "";
  } catch { /* session may have expired; the next /me check handles it */ }
}
setInterval(() => { if (!$("app").hidden && !document.hidden) refreshQueue(); }, 1500);

// ----- admin -----
const button = (label, onclick) => {
  const b = document.createElement("button");
  b.textContent = label;
  b.onclick = async () => {
    try { await onclick(); } catch (err) { $("admin-error").textContent = err.message; }
  };
  return b;
};

async function loadAdmin() {
  const { guests } = await api("/guests");
  $("guests").replaceChildren(...guests.map((g) => {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = g.username + (g.hasPassword ? " (tem senha)" : "");
    const actions = document.createElement("span");
    actions.className = "actions";
    actions.append(
      button("Copiar link", async () => {
        await navigator.clipboard.writeText(`${location.origin}/?key=${g.linkToken}`);
        $("admin-error").textContent = "";
      }),
      button("Novo link", async () => {
        if (!confirm(`Substituir o link de ${g.username}? O link antigo deixa de funcionar e a pessoa será desconectada.`)) return;
        await api(`/guests/${g.id}/link`, "POST");
        loadAdmin();
      }),
      button("Remover", async () => {
        if (!confirm(`Remover ${g.username}?`)) return;
        await api("/guests/" + g.id, "DELETE");
        loadAdmin();
      }),
    );
    li.append(name, actions);
    return li;
  }));
}

$("guest-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("admin-error").textContent = "";
  try {
    await api("/guests", "POST", { name: $("guest-name").value });
    $("guest-name").value = "";
    loadAdmin();
  } catch (err) {
    $("admin-error").textContent = err.message;
  }
});

// ----- boot -----
const key = new URLSearchParams(location.search).get("key");
if (key) {
  history.replaceState(null, "", "/"); // keep the link out of history and screenshots
  try {
    showApp((await api("/redeem", "POST", { key })).user);
  } catch (err) {
    showAuth(err.message);
  }
} else {
  const { user } = await api("/me");
  user ? showApp(user) : showAuth();
}
