const byId = id => document.getElementById(id);
const provider = byId("provider");
const model = byId("model");
const message = byId("message");
const transcript = byId("transcript");
const form = document.querySelector("form");
const empty = byId("empty");
const models = { Ollama: model.value, OpenAI: "gpt-5.4-mini", Gemini: "gemini-3.5-flash-lite" };
const temperature = byId("temperature");
const thinking = byId("thinking");
thinking.onchange = saveConnection;
temperature.oninput = controls;
temperature.onchange = () => {
  if (temperature.reportValidity()) saveConnection();
};

function temperatureValue() {
  return temperature.value === "" ? undefined : temperature.valueAsNumber;
}

function samplingSettings() {
  return {
    temperature: temperatureValue(),
    thinking: provider.value === "Ollama" && thinking.value ? thinking.value === "enabled" : undefined,
  };
}

const endpoint = "/api/conversations";
const selectionKey = "direct.selectedChat";
let active = null;
let pendingRetry = null;
let selected = null;
let navigation = 0;
let listing = 0;
let loading = true;
let saving = Promise.resolve();
const names = { ollama: "Ollama", openai: "OpenAI", gemini: "Gemini" };

function modelId() {
  return provider.value.toLowerCase() + "/" + model.value.trim();
}

function label(id) {
  const slash = id.indexOf("/");
  return names[id.slice(0, slash)] + " · " + id.slice(slash + 1);
}

function showError(error) {
  byId("error").textContent = error?.message || "";
  byId("error").hidden = !error;
}

async function api(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const payload = await response.json();
    throw new Error(payload.error?.message || "History request failed.", { cause: payload.error?.code });
  }
  return response;
}

function jsonRequest(method, body) {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

async function refresh() {
  const version = ++listing;
  const chats = await (await api(endpoint)).json();
  if (listing !== version) return;
  byId("chats").replaceChildren(...chats.map(chat => {
    const button = document.createElement("button");
    button.textContent = chat.title;
    if (chat.id === selected) {
      button.setAttribute("aria-current", "page");
      byId("title").textContent = chat.title;
    }
    button.onclick = () => openChat(chat.id);
    return button;
  }));
}

const number = new Intl.NumberFormat("en");
const tokens = value => number.format(value) + (value === 1 ? " token" : " tokens");
const installed = byId("installed");
const tagOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const inventoryStatus = byId("inventory-status");
let inventoryRequest;

async function refreshModels() {
  inventoryRequest?.abort();
  installed.hidden = true;
  installed.replaceChildren();
  byId("inventory").hidden = provider.value !== "Ollama";
  if (byId("connection").hidden || provider.value !== "Ollama" || loading) return;

  inventoryRequest = new AbortController();
  const { signal } = inventoryRequest;
  inventoryStatus.textContent = "Checking installed models…";
  try {
    const response = await api("/api/ollama/models", { signal });
    const { models } = await response.json();
    if (signal.aborted) return;
    inventoryStatus.textContent = models.length ? "" : "No models installed in Ollama.";
    models.sort((a, b) => tagOrder.compare(a.name, b.name));
    for (const { name, loaded, contextLength } of models) {
      const status = loaded === null ? "Status unknown" : loaded ? "Loaded" : "Not loaded";
      const allocation = contextLength ? " · " + tokens(contextLength) : "";
      installed.add(new Option(name + " · " + status + allocation, name));
    }
    installed.size = Math.max(2, Math.min(5, models.length));
    installed.value = model.value;
    installed.hidden = !models.length;
  } catch {
    if (!signal.aborted) inventoryStatus.textContent = "Couldn’t list models. Check the Ollama connection and refresh.";
  }
}

byId("refresh-models").onclick = refreshModels;
installed.onchange = () => {
  models.Ollama = model.value = installed.value;
  controls();
  saveConnection();
};

function tab(connection) {
  byId("connection").hidden = !connection;
  byId("chat-panel").hidden = connection;
  refreshModels();
  for (const button of document.querySelectorAll('[role="tab"]')) {
    const chosen = button.id === (connection ? "connection-tab" : "chat-tab");
    button.setAttribute("aria-selected", String(chosen));
    button.tabIndex = chosen ? 0 : -1;
  }
}
for (const button of document.querySelectorAll('[role="tab"]')) {
  button.onclick = () => tab(button.id === "connection-tab");
  button.onkeydown = event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const connection = event.key === "End" || (event.key !== "Home" && button.id === "chat-tab");
    tab(connection);
    byId(connection ? "connection-tab" : "chat-tab").focus();
  };
}
byId("toggle").onclick = event => {
  const button = event.currentTarget;
  button.setAttribute("aria-expanded", String(button.getAttribute("aria-expanded") !== "true"));
};

function remember(id) {
  selected = id;
  if (id) localStorage.setItem(selectionKey, id);
  else localStorage.removeItem(selectionKey);
}

function budgetDetails(budget) {
  const section = document.createElement("div");
  if (!budget) {
    section.textContent = "Historical budget information is unavailable";
    return section;
  }
  let source = { loaded: "Loaded Ollama allocation", "per-model": "Per-model setting", default: "Default fallback" }[budget.source];
  if (budget.loadedAllocation !== undefined) source += " (caps a loaded Ollama allocation of " + tokens(budget.loadedAllocation) + ")";
  const figures = document.createElement("dl");
  for (const [label, value] of [
    ["Effective window", tokens(budget.effectiveWindow)], ["Window source", source],
    ["Input budget", tokens(budget.inputBudget)], ["Reply allowance", tokens(budget.replyAllowance)],
    ["Estimated input before compaction", tokens(budget.estimatedBefore)], ["Estimated input dispatched", tokens(budget.estimatedAfter)],
  ]) {
    const term = document.createElement("dt");
    const description = document.createElement("dd");
    term.textContent = label;
    description.textContent = value;
    figures.append(term, description);
  }
  const summary = document.createElement("div");
  if (budget.summary === "generated") {
    summary.textContent = "Generated a summary. Estimated input was " + tokens(budget.estimatedBefore)
      + ", above the " + number.format(budget.inputBudget) + "-token input budget.";
  } else if (budget.summary === "reused") {
    summary.textContent = "Reused the previous summary because the input already fit the budget.";
  } else {
    summary.textContent = "The input fit without a summary.";
  }
  section.append(figures, summary);
  return section;
}

function contextButton(reply, id, exchange) {
  const details = document.createElement("details");
  const label = document.createElement("summary");
  label.textContent = "View context sent";
  const content = document.createElement("div");
  details.append(label, content);
  reply.note.after(details);
  let loaded = false;
  details.ontoggle = async () => {
    if (!details.open || loaded) return;
    loaded = true;
    content.textContent = "Loading…";
    try {
      const response = await api(endpoint + "/" + id + "/exchanges/" + exchange + "/context");
      const { messages, budget } = await response.json();
      content.replaceChildren(budgetDetails(budget), ...messages.map(message => {
        const entry = document.createElement("p");
        entry.textContent = message.role + "\n" + message.content;
        return entry;
      }));
    } catch (error) {
      loaded = false;
      content.textContent = error.message;
    }
  };
}

function renderChat(chat) {
  temperature.value = chat.sampling?.temperature ?? "";
  thinking.value = { true: "enabled", false: "disabled" }[chat.sampling?.thinking] ?? "";
  const slash = chat.model.indexOf("/");
  provider.value = names[chat.model.slice(0, slash)];
  models[provider.value] = model.value = chat.model.slice(slash + 1);
  transcript.replaceChildren();
  for (const item of chat.exchanges) {
    turn("user", "You", item.user);
    const reply = turn("assistant", label(item.model), item.assistant);
    reply.note.textContent = { active: "Reply in progress", stopped: "Stopped", failed: "Failed", interrupted: "Interrupted" }[item.status] || "";
    if (item.hasContext) contextButton(reply, chat.id, item.id);
    else if (item.status !== "active") {
      const unavailable = document.createElement("small");
      unavailable.textContent = "Context unavailable";
      reply.note.after(unavailable);
    }
  }
}

async function openChat(id) {
  const version = ++navigation;
  pendingRetry = null;
  active?.controller.abort();
  active = null;
  loading = true;
  showError(null);
  remember(id);
  if (!id) {
    temperature.value = "";
    thinking.value = "";
  }
  byId("toggle").setAttribute("aria-expanded", "false");
  tab(false);
  transcript.replaceChildren(empty);
  message.value = "";
  byId("title").textContent = "Conversation";
  byId("status").textContent = "";
  controls();
  try {
    await saving;
    await refresh();
    if (navigation !== version) return;
    if (id) {
      let chat = await (await api(endpoint + "/" + id)).json();
      if (navigation !== version) return;
      renderChat(chat);
      // A different tab may own this stream, or a reload may still be cancelling it.
      while (chat.exchanges.at(-1)?.status === "active") {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (navigation !== version) return;
        chat = await (await api(endpoint + "/" + id)).json();
        if (navigation !== version) return;
        renderChat(chat);
      }
    }
    loading = false;
    if (!byId("connection").hidden) refreshModels();
  } catch (error) {
    if (navigation === version) showError(error);
  } finally {
    if (navigation === version) {
      controls();
      message.focus();
    }
  }
}

function saveConnection() {
  if (!selected || loading || !model.value.trim() || !temperature.validity.valid) return;
  const url = endpoint + "/" + selected;
  const options = jsonRequest("PATCH", { model: modelId(), ...samplingSettings() });
  const version = navigation;
  saving = saving.then(() => api(url, options)).catch(error => {
    if (version === navigation) showError(error);
  });
}

function controls() {
  byId("sampling").disabled = loading || Boolean(active);
  byId("send").disabled = !temperature.validity.valid || loading || Boolean(active) || !message.value.trim() || !model.value.trim();
  byId("delete-chat").hidden = !selected;
  byId("delete-chat").disabled = loading || Boolean(active);
  byId("stop").hidden = !active;
  installed.disabled = provider.disabled = model.disabled = loading || Boolean(active);
  byId("selection").textContent = label(modelId());
  byId("hint").hidden = provider.value !== "Ollama";
  byId("thinking-setting").hidden = provider.value !== "Ollama";
}

provider.onchange = () => {
  model.value = models[provider.value];
  refreshModels();
  thinking.value = "";
  saveConnection();
  controls();
};
model.oninput = () => {
  models[provider.value] = model.value;
  installed.value = model.value;
  controls();
};
model.onchange = saveConnection;
message.oninput = controls;
message.onkeydown = event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    form.requestSubmit();
  }
};

function turn(role, label, text) {
  const article = document.createElement("article");
  article.className = role;
  const title = document.createElement("h2");
  title.textContent = label;
  const body = document.createElement("p");
  body.textContent = text;
  const note = document.createElement("small");
  article.append(title, body, note);
  transcript.append(article);
  transcript.scrollTop = transcript.scrollHeight;
  return { body, note };
}

// The gateway emits one data line per event. Reads can split a line or UTF-8 character.
async function readReply(response, request) {
  let buffer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    if (request !== active) return;
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).trimEnd();
      buffer = buffer.slice(end + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trimStart();
      if (data === "[DONE]") return;
      const payload = JSON.parse(data);
      if (payload.error) throw new Error(payload.error.code === "upstream_failure" ? "Incomplete reply — " + payload.error.message : payload.error.message);
      if (payload.status) {
        const summarizing = payload.status === "summarizing";
        request.note.textContent = summarizing ? "Summarizing earlier messages…" : "Responding…";
        byId("status").textContent = request.note.textContent;
        if (payload.status === "dispatching") contextButton(request, request.chatId, request.exchangeId);
        continue;
      }
      const content = payload.choices[0].delta.content;
      if (content) {
        const follow = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 48;
        request.body.append(content);
        if (follow) transcript.scrollTop = transcript.scrollHeight;
      }
    }
  }
  throw new Error("Incomplete reply — the stream ended early.");
}

function finish(request, note) {
  request.note.textContent = note;
  byId("status").textContent = note || "Reply complete";
  active = null;
  controls();
}

form.onsubmit = async event => {
  event.preventDefault();
  if (byId("send").disabled) return;
  const user = { role: "user", content: message.value };
  empty.remove();
  turn("user", "You", user.content);
  const request = {
    ...turn("assistant", provider.value + " · " + model.value.trim(), ""),
    controller: new AbortController(),
  };
  active = request;
  message.value = "";
  controls();
  message.focus();
  request.note.textContent = "Responding…";
  byId("status").textContent = "Waiting for reply";
  const sampling = samplingSettings();
  if (pendingRetry && (pendingRetry.body.temperature !== sampling.temperature || pendingRetry.body.thinking !== sampling.thinking)) pendingRetry = null;
  const retry = pendingRetry?.body.message === user.content && pendingRetry.body.model === modelId() ? pendingRetry : null;
  const id = retry?.id || selected || crypto.randomUUID();
  const version = navigation;
  const body = retry?.body || { ...sampling, model: modelId(), message: user.content, exchangeId: crypto.randomUUID() };
  pendingRetry = null;
  showError(null);
  try {
    await saving;
    const response = await api(endpoint + "/" + id + "/exchanges", {
      ...jsonRequest("POST", body), signal: request.controller.signal,
    });
    if (request !== active) return;
    remember(id);
    refresh().catch(error => { if (navigation === version) showError(error); });
    request.chatId = id;
    request.exchangeId = body.exchangeId;
    await readReply(response, request);
    if (request === active) finish(request, "");
  } catch (error) {
    if (request !== active) return;
    if (error.cause === "duplicate_exchange") {
      await openChat(id);
      return;
    }
    // A lost response can hide a committed exchange. Reuse its IDs on resubmission.
    if (error instanceof TypeError) pendingRetry = { id, body };
    if (!message.value) message.value = user.content;
    finish(request, error.message);
    showError(error);
  }
};

byId("stop").onclick = () => {
  if (!active) return;
  active.controller.abort();
  finish(active, "Stopped");
  message.focus();
};
byId("delete-chat").onclick = async () => {
  const id = selected;
  if (!id || !window.confirm('Permanently delete “' + byId("title").textContent + '” and all its messages?')) return;
  const version = navigation;
  loading = true;
  controls();
  try {
    await saving;
    await api(endpoint + "/" + id, { method: "DELETE" });
    if (selected === id) await openChat(null);
    else await refresh();
  } catch (error) {
    if (navigation === version) {
      loading = false;
      controls();
      showError(error);
    }
  }
};
byId("reset").onclick = () => openChat(null);
openChat(localStorage.getItem(selectionKey));
