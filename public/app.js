const $ = (id) => document.getElementById(id);
const api = async (path, method = "GET", body) => {
  const r = await fetch("/api" + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "Request failed");
  return data;
};

const inviteFromUrl = new URLSearchParams(location.search).get("invite");

function showAuth() {
  $("app").hidden = true;
  $("auth").hidden = false;
  if (inviteFromUrl) {
    $("auth-title").textContent = "Create your account";
    $("invite").hidden = false;
    $("invite").value = inviteFromUrl;
    $("auth-submit").textContent = "Register";
    $("password").autocomplete = "new-password";
  }
}

function showApp(user) {
  $("auth").hidden = true;
  $("app").hidden = false;
  $("who").textContent = user.username;
  $("admin").hidden = !user.isAdmin;
  if (user.isAdmin) loadAdmin();
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("auth-error").textContent = "";
  try {
    const body = { username: $("username").value, password: $("password").value };
    const { user } = inviteFromUrl
      ? await api("/register", "POST", { ...body, invite: $("invite").value })
      : await api("/login", "POST", body);
    history.replaceState(null, "", "/");
    $("password").value = "";
    showApp(user);
  } catch (err) {
    $("auth-error").textContent = err.message;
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
  setProgress(0, "Starting…");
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
    if (j.status === "error") throw new Error(j.error || "Download failed");
    if (j.status === "done") {
      setProgress(100, "Done: " + j.filename);
      const a = document.createElement("a");
      a.href = `/api/jobs/${id}/file`;
      a.download = j.filename;
      a.click();
      return;
    }
    setProgress(j.progress, j.status === "converting" ? "Converting to MP3…" : `Downloading… ${Math.round(j.progress)}%`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

// ----- admin -----
const fmt = (t) => new Date(t).toLocaleDateString();

async function loadAdmin() {
  const [{ invites }, { users }] = await Promise.all([api("/invites"), api("/users")]);
  const inv = $("invites");
  inv.replaceChildren(...invites.map((i) => {
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.textContent = i.used_by ? `${i.code.slice(0, 6)}… used by ${i.used_by}` : `${i.code.slice(0, 6)}… expires ${fmt(i.expires_at)}`;
    li.append(span);
    if (!i.used_by) {
      const b = document.createElement("button");
      b.textContent = "Revoke";
      b.onclick = async () => { await api("/invites/" + i.code, "DELETE"); loadAdmin(); };
      li.append(b);
    }
    return li;
  }));
  $("users").replaceChildren(...users.map((u) => {
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.textContent = u.username + (u.isAdmin ? " (admin)" : "");
    li.append(span);
    if (!u.isAdmin) {
      const b = document.createElement("button");
      b.textContent = "Remove";
      b.onclick = async () => { if (confirm(`Remove ${u.username}?`)) { await api("/users/" + u.id, "DELETE"); loadAdmin(); } };
      li.append(b);
    }
    return li;
  }));
}

$("new-invite").addEventListener("click", async () => {
  const { code } = await api("/invites", "POST", { days: 7 });
  const link = `${location.origin}/?invite=${code}`;
  $("invite-link").textContent = link;
  navigator.clipboard?.writeText(link).catch(() => {});
  loadAdmin();
});

// ----- boot -----
const { user } = await api("/me");
user ? showApp(user) : showAuth();
