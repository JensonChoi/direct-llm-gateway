const byId = id => document.getElementById(id);
const provider = byId("provider");
const model = byId("model");
const message = byId("message");
const transcript = byId("transcript");
const form = document.querySelector("form");
const empty = byId("empty");
const models = { Ollama: model.value, OpenAI: "gpt-5.4-mini", Gemini: "gemini-3.5-flash-lite" };
let history = [];
let active = null;

function controls() {
  byId("send").disabled = Boolean(active) || !message.value.trim() || !model.value.trim();
  byId("stop").hidden = !active;
  provider.disabled = model.disabled = Boolean(active);
}

provider.onchange = () => {
  model.value = models[provider.value];
  byId("hint").hidden = provider.value !== "Ollama";
  controls();
};
model.oninput = () => {
  models[provider.value] = model.value;
  controls();
};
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
      const content = JSON.parse(data).choices[0].delta.content;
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
  let failure = "Connection failed — check that the gateway is running.";
  try {
    const response = await fetch("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: request.controller.signal,
      body: JSON.stringify({
        model: provider.value.toLowerCase() + "/" + model.value.trim(),
        messages: [...history, user],
        stream: true,
      }),
    });
    if (!response.ok) {
      failure = "Gateway error (" + response.status + ")";
      const payload = await response.json();
      if (payload.error?.message) failure += " — " + payload.error.message;
      throw new Error(failure);
    }
    failure = "Incomplete reply — the stream was interrupted.";
    await readReply(response, request);
    if (request !== active) return;
    history.push(user, { role: "assistant", content: request.body.textContent });
    finish(request, "");
  } catch {
    if (request !== active) return;
    if (!message.value) message.value = user.content;
    finish(request, failure);
  }
};

byId("stop").onclick = () => {
  if (!active) return;
  active.controller.abort();
  finish(active, "Stopped");
  message.focus();
};
byId("reset").onclick = () => {
  active?.controller.abort();
  active = null;
  history = [];
  transcript.replaceChildren(empty);
  message.value = "";
  byId("status").textContent = "New conversation";
  controls();
  message.focus();
};
