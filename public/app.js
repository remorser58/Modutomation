const state = {
  sessionId: null,
  models: [],
};

function el(id) {
  return document.getElementById(id);
}

async function apiJson(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error ? data.error.message : "HTTP " + res.status);
  }
  return data;
}

async function refreshMeta() {
  const [health, modelsRes, sessionsRes] = await Promise.all([
    apiJson("/v1/health"),
    apiJson("/v1/models"),
    apiJson("/v1/sessions"),
  ]);

  state.models = modelsRes.data || [];
  const select = el("model-select");
  select.innerHTML = "";
  for (const m of state.models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.id + " (" + m.status + ")";
    select.appendChild(opt);
  }

  const healthBar = el("health-bar");
  healthBar.innerHTML = "";
  for (const [name, st] of Object.entries(health.providers || {})) {
    const span = document.createElement("span");
    span.className = "badge " + (st.cooldownRemainingSec > 0 ? "warn" : "ok");
    span.textContent =
      name +
      (st.cooldownRemainingSec > 0 ? " cooldown " + st.cooldownRemainingSec + "s" : " ready");
    healthBar.appendChild(span);
  }

  const pills = el("harness-pills");
  pills.innerHTML = "";
  for (const h of health.harnesses?.activeTargets || []) {
    const span = document.createElement("span");
    span.className = "badge ok";
    span.textContent = h;
    pills.appendChild(span);
  }

  renderSessionList(sessionsRes.sessions || []);
  el("connect-snippet").textContent = [
    "OpenAI 2api Base URL: " + location.origin + "/v1",
    "Streamable MCP URL: " + location.origin + "/mcp",
    "",
    "CLI 1-Click MCP Connect:",
    "  modu connect omp",
    "  modu connect codex",
    "  modu connect claude-code",
  ].join("\n");
}

function renderSessionList(sessions) {
  const list = el("session-list");
  list.innerHTML = "";
  for (const s of sessions) {
    const item = document.createElement("div");
    item.className = "session-item" + (s.id === state.sessionId ? " active" : "");
    item.textContent = (s.title || "새 대화") + " [" + s.id.slice(0, 8) + "]";
    item.onclick = () => loadSession(s.id);
    list.appendChild(item);
  }
}

async function loadSession(id) {
  state.sessionId = id;
  el("session-id-label").textContent = "session: " + id;
  const data = await apiJson("/v1/sessions/" + encodeURIComponent(id));
  const log = el("chat-log");
  log.innerHTML = "";
  for (const t of data.turns || []) {
    appendMessageBubble(
      t.role,
      t.content,
      t.provider ? t.provider + " / " + (t.contextStrategy || "-") : "",
    );
  }
  const sessionsRes = await apiJson("/v1/sessions");
  renderSessionList(sessionsRes.sessions || []);
}

function appendMessageBubble(role, text, meta) {
  const log = el("chat-log");
  const div = document.createElement("div");
  div.className = "msg " + (role === "user" ? "user" : "assistant");
  div.textContent = text;
  if (meta) {
    const sub = document.createElement("div");
    sub.className = "msg-meta";
    sub.textContent = meta;
    div.appendChild(sub);
  }
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
  return div;
}

el("chat-form").onsubmit = async (e) => {
  e.preventDefault();
  const prompt = el("chat-input").value.trim();
  if (!prompt) return;
  el("chat-input").value = "";
  appendMessageBubble("user", prompt, "");
  const botDiv = appendMessageBubble("assistant", "응답 생성 중...", "");

  try {
    const res = await fetch("/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(state.sessionId ? { "X-Modu-Session-Id": state.sessionId } : {}),
      },
      body: JSON.stringify({
        model: el("model-select").value || "modu/auto",
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ? data.error.message : "HTTP " + res.status);
    state.sessionId = res.headers.get("X-Modu-Session-Id") || data.session_id || state.sessionId;
    const strategy = res.headers.get("X-Modu-Context-Strategy") || "-";
    const provider = res.headers.get("X-Modu-Provider") || data.provider || "-";
    const synced = res.headers.get("X-Modu-Harness-Synced") || "-";
    el("context-badge").textContent = "strategy: " + strategy;
    el("session-id-label").textContent = state.sessionId ? "session: " + state.sessionId : "";
    botDiv.textContent = data.choices[0].message.content;
    const sub = document.createElement("div");
    sub.className = "msg-meta";
    sub.textContent = provider + " | strategy=" + strategy + " | harness=" + synced;
    botDiv.appendChild(sub);
    await refreshMeta();
  } catch (err) {
    botDiv.textContent = "오류: " + err.message;
  }
};

el("chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    el("chat-form").requestSubmit();
  }
});

el("new-session-btn").onclick = () => {
  state.sessionId = null;
  el("session-id-label").textContent = "";
  el("context-badge").textContent = "strategy: fresh";
  el("chat-log").innerHTML = "";
};

el("branch-btn").onclick = async () => {
  if (!state.sessionId) return;
  const res = await apiJson("/v1/sessions/" + encodeURIComponent(state.sessionId) + "/branch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  await loadSession(res.branch.id);
};

el("compact-btn").onclick = async () => {
  if (!state.sessionId) return;
  const res = await apiJson("/v1/sessions/" + encodeURIComponent(state.sessionId) + "/compact", {
    method: "POST",
  });
  alert("압축 완료: upToSeq=" + res.upToSeq);
};

el("session-search").oninput = async (e) => {
  const q = e.target.value.trim();
  if (!q) {
    const s = await apiJson("/v1/sessions");
    renderSessionList(s.sessions || []);
    return;
  }
  const hits = await apiJson("/v1/sessions/search?q=" + encodeURIComponent(q));
  const list = el("session-list");
  list.innerHTML = "";
  for (const h of hits.hits || []) {
    const item = document.createElement("div");
    item.className = "session-item";
    item.textContent = "#" + h.seq + " " + h.title + " - " + h.snippet;
    item.onclick = () => loadSession(h.sessionId);
    list.appendChild(item);
  }
};

el("compare-form").onsubmit = async (e) => {
  e.preventDefault();
  const prompt = el("compare-input").value.trim();
  if (!prompt) return;
  const grid = el("compare-grid");
  grid.innerHTML = "<div class='card'>비교 요청 중...</div>";
  const data = await apiJson("/v1/compare", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, mode: el("compare-mode").value }),
  });
  grid.innerHTML = "";
  for (const r of data.results || []) {
    const card = document.createElement("div");
    card.className = "card";
    const h2 = document.createElement("h2");
    h2.textContent = r.provider + " (" + r.latencyMs + "ms)";
    const pre = document.createElement("div");
    pre.style.whiteSpace = "pre-wrap";
    pre.textContent = r.error ? "오류: " + r.error : r.text;
    card.appendChild(h2);
    card.appendChild(pre);
    grid.appendChild(card);
  }
};

el("tts-form").onsubmit = async (e) => {
  e.preventDefault();
  const res = await fetch("/v1/audio/speech", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input: el("tts-text").value, voice: el("tts-voice").value }),
  });
  if (!res.ok) {
    alert("TTS 실패: HTTP " + res.status);
    return;
  }
  const blob = await res.blob();
  el("tts-audio").src = URL.createObjectURL(blob);
  el("tts-audio").play();
};

el("refresh-trends").onclick = async () => {
  const data = await apiJson("/v1/trends");
  const list = el("trends-list");
  list.innerHTML = "";
  for (const k of data.keywords || []) {
    const li = document.createElement("li");
    li.textContent = k.keyword + (k.status ? " (" + k.status + ")" : "");
    list.appendChild(li);
  }
};

el("auth-form").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await apiJson("/v1/auth/import-curl", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: el("auth-provider").value, raw: el("auth-raw").value }),
    });
    el("auth-msg").textContent = "저장 완료!";
    await refreshMeta();
  } catch (err) {
    el("auth-msg").textContent = "오류: " + err.message;
  }
};

for (const btn of document.querySelectorAll(".tab")) {
  btn.onclick = () => {
    for (const b of document.querySelectorAll(".tab")) b.classList.remove("active");
    for (const p of document.querySelectorAll(".panel")) p.classList.remove("active");
    btn.classList.add("active");
    el("tab-" + btn.dataset.tab).classList.add("active");
  };
}

void refreshMeta();
