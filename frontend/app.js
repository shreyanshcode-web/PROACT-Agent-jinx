const STORAGE_KEY = "jinx-api-url";
const IS_LOCALHOST = ["localhost", "127.0.0.1"].includes(window.location.hostname);
const DEFAULT_PROD_API = "https://proact-agent-jinx-api.onrender.com";
const DEFAULT_LOCAL_API = "http://127.0.0.1:8000";

function getDefaultApiBase() {
  return (IS_LOCALHOST ? DEFAULT_LOCAL_API : DEFAULT_PROD_API).replace(/\/$/, "");
}

function getApiBase() {
  const override = window.JINX_API_URL || window.localStorage.getItem(STORAGE_KEY);
  return (override || getDefaultApiBase()).trim().replace(/\/$/, "");
}

const $ = (selector) => document.querySelector(selector);
let authToken = "";

function setConsole(selector, payload) {
  const el = $(selector);
  el.textContent = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
}

async function apiFetch(path, options = {}) {
  const baseUrl = getApiBase();
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (authToken && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${authToken}`);
  }
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!response.ok) {
    const detail = data?.detail || response.statusText || "Request failed";
    throw new Error(`HTTP ${response.status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
  return data;
}

async function refreshHealth() {
  const dot = $("#health-dot");
  const label = $("#health-label");
  const start = performance.now();
  try {
    const data = await apiFetch("/health");
    const elapsed = Math.round(performance.now() - start);
    dot.className = "dot ok";
    label.textContent = `Online · ${getApiBase()}`;
    $("#metric-service").textContent = data?.service || "proact-agent-jinx-api";
    $("#metric-provider").textContent = data?.llm_provider || "gemini";
    $("#metric-queue").textContent = String(data?.queue_depth ?? 0);
    $("#metric-tasks").textContent = String(data?.tasks_recorded ?? 0);
    $("#metric-latency").textContent = `${elapsed} ms`;
  } catch (error) {
    dot.className = "dot err";
    label.textContent = `Offline · ${error.message}`;
    $("#metric-latency").textContent = "—";
  }
}

async function refreshTasks() {
  const container = $("#task-list");
  try {
    const data = await apiFetch("/api/tasks");
    const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    if (!tasks.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No tasks queued yet. Submit a prompt above to inspect execution entries.";
      container.replaceChildren(empty);
      return;
    }
    const nodes = tasks.map((task) => {
      const card = document.createElement("article");
      card.className = "task-item";

      const meta = document.createElement("div");
      meta.className = "task-meta";
      const idSpan = document.createElement("span");
      idSpan.textContent = `#${task.id || "task"} · ${task.status || "queued"}`;
      const timeSpan = document.createElement("span");
      timeSpan.textContent = task.created_at ? new Date(task.created_at).toLocaleTimeString() : "";
      meta.replaceChildren(idSpan, timeSpan);

      const promptP = document.createElement("p");
      promptP.className = "task-prompt";
      promptP.textContent = task.prompt || "";

      const replyP = document.createElement("p");
      replyP.className = "task-reply";
      replyP.textContent = task.reply || "";

      card.replaceChildren(meta, promptP, replyP);
      return card;
    });
    container.replaceChildren(...nodes);
  } catch (error) {
    const err = document.createElement("p");
    err.className = "empty";
    err.textContent = `Unable to load tasks: ${error.message}`;
    container.replaceChildren(err);
  }
}

async function refreshCapabilities() {
  const grid = $("#capabilities-grid");
  const badge = $("#cap-count");
  try {
    const data = await apiFetch("/api/capabilities");
    const caps = data?.capabilities || {};
    const entries = Object.entries(caps);
    badge.textContent = `${entries.length} groups`;
    if (!entries.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "No micro-module directory reported.";
      grid.replaceChildren(empty);
      return;
    }
    const cards = entries.map(([name, info]) => {
      const div = document.createElement("div");
      div.className = "cap-card";
      const title = document.createElement("strong");
      title.textContent = name;
      const stats = document.createElement("span");
      stats.textContent = `${info.files ?? 0} files · ${info.modules ?? 0} modules`;
      div.replaceChildren(title, stats);
      return div;
    });
    grid.replaceChildren(...cards);
  } catch (error) {
    badge.textContent = "unavailable";
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = `Capabilities endpoint unreachable: ${error.message}`;
    grid.replaceChildren(empty);
  }
}

async function refreshAll() {
  await Promise.all([refreshHealth(), refreshTasks(), refreshCapabilities()]);
}

function initControls() {
  const input = $("#api-base-input");
  input.value = getApiBase();

  $("#save-api-btn").addEventListener("click", () => {
    const nextUrl = input.value.trim().replace(/\/$/, "");
    if (!nextUrl) return;
    window.localStorage.setItem(STORAGE_KEY, nextUrl);
    refreshAll();
  });

  $("#reset-api-btn").addEventListener("click", () => {
    window.localStorage.removeItem(STORAGE_KEY);
    input.value = getApiBase();
    refreshAll();
  });

  $("#refresh-all-btn").addEventListener("click", refreshAll);
  $("#refresh-tasks-btn").addEventListener("click", refreshTasks);

  document.querySelectorAll("[data-prompt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("#prompt-input").value = btn.dataset.prompt || "";
      $("#prompt-input").focus();
    });
  });

  $("#prompt-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const promptText = $("#prompt-input").value.trim();
    if (!promptText) return;
    setConsole("#prompt-output", "// Dispatching prompt to FastAPI queue…");
    try {
      const result = await apiFetch("/api/prompt", {
        method: "POST",
        body: JSON.stringify({ prompt: promptText }),
      });
      setConsole("#prompt-output", result);
      await Promise.all([refreshHealth(), refreshTasks()]);
    } catch (error) {
      setConsole("#prompt-output", `// Error: ${error.message}`);
    }
  });

  async function submitAuth(endpoint) {
    const username = $("#auth-username").value.trim();
    const password = $("#auth-password").value;
    if (!username || !password) return;
    setConsole("#auth-output", `// Calling ${endpoint}…`);
    try {
      const result = await apiFetch(endpoint, {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });
      if (result?.token) {
        authToken = result.token;
        $("#auth-badge").textContent = `Token: ${result.token}`;
      }
      setConsole("#auth-output", result);
    } catch (error) {
      setConsole("#auth-output", `// Error: ${error.message}`);
    }
  }

  $("#auth-form").addEventListener("submit", (event) => {
    event.preventDefault();
    submitAuth("/api/login");
  });

  $("#signup-btn").addEventListener("click", () => {
    submitAuth("/api/signup");
  });
}

initControls();
refreshAll();
