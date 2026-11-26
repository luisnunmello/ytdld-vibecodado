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
  $("progress").hidden = false;
  setProgress(0, "Iniciando…");
  try {
    const { id } = await api("/jobs", "POST", { url: $("url").value });
    await poll(id);
  } catch (err) {
    $("dl-error").textContent = err.message;
    $("progress").hidden = true;
  } finally {
    $("dl-btn").disabled = false;
  }
});

function setProgress(pct, text) {
  $("bar-fill").style.width = pct + "%";
  $("status").textContent = text;
}

async function poll(id) {
  for (;;) {
    const j = await api("/jobs/" + id);
    if (j.status === "error") throw new Error(j.error || "Falha no download");
    if (j.status === "done") {
      setProgress(100, "Pronto: " + j.filename);
      const a = document.createElement("a");
      a.href = `/api/jobs/${id}/file`;
      a.download = j.filename;
      a.click();
      return;
    }
    setProgress(j.progress, j.status === "converting" ? "Convertendo para MP3…" : `Baixando… ${Math.round(j.progress)}%`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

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
