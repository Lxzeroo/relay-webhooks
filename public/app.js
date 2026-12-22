const $ = (s) => document.querySelector(s);
const store = { get() { try { return localStorage.getItem("relayKey"); } catch { return null; } },
  set(v) { try { v ? localStorage.setItem("relayKey", v) : localStorage.removeItem("relayKey"); } catch {} } };
let key = store.get(), timer, seen = "", seenEndpoints = "", refreshId = 0;
let endpoints = [];

async function api(path, method = "GET", body, activeKey = key) {
  const res = await fetch("/api/" + path, {
    method, headers: { ...(activeKey && { authorization: "Bearer " + activeKey }), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "The request failed. Try again."), { status: res.status });
  return data;
}
const say = (t) => { $("#msg").textContent = t; };
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
const act = (fn) => async (ev) => {
  ev.preventDefault();
  const button = ev.submitter ?? ev.currentTarget;
  if (button instanceof HTMLButtonElement) button.disabled = true;
  try { say(""); await fn(ev); await refresh(); }
  catch (e) { say(e.message); }
  finally { if (button instanceof HTMLButtonElement) button.disabled = false; }
};
const time = (t) => new Date(t).toLocaleTimeString();

function show() {
  $("#start").hidden = !!key; $("#app").hidden = !key;
  if (!key) return;
  $("#key").textContent = key;
  $("#curl").textContent = `curl -X POST ${location.origin}/api/events \\\n  -H "Authorization: Bearer $RELAY_KEY" \\\n  -H "Idempotency-Key: order-1001" \\\n  -d '{"endpointId":"ep_...","type":"order.paid","data":{"orderId":"1001"}}'`;
}

function connection(status, text) {
  const badge = $("#connection");
  badge.dataset.status = status;
  if (badge.textContent !== text) badge.textContent = text;
}

function renderOverview(overview) {
  for (const metric of ["total", "queued", "retrying", "delivered", "failed"]) {
    $("#" + metric).textContent = String(overview[metric]);
  }
  $("#next-retry").textContent = overview.nextRetryAt === null ? "No retry scheduled" : "Next retry at " + time(overview.nextRetryAt);
}

function render(s) {
  renderOverview(s.overview);
  const fingerprint = JSON.stringify(s);
  if (fingerprint === seen) return;
  seen = fingerprint;
  endpoints = s.endpoints;
  const endpointFingerprint = JSON.stringify(endpoints);
  if (endpointFingerprint !== seenEndpoints) {
    seenEndpoints = endpointFingerprint;
    $("#saved-destinations").replaceChildren(...endpoints.map((p) => {
      const option = new Option("", p.inbox ? p.id : p.url);
      option.label = p.inbox ? "Test inbox" : p.id;
      return option;
    }));
    renderEndpoints();
  }
  renderEvents(s);
}

function renderEndpoints() {
  $("#endpoints").replaceChildren(...endpoints.map((p) => {
    const li = el("li");
    li.append(el("b", p.inbox ? "Test inbox" : "Your URL"), el("small", p.url), el("small", "Signing secret: " + p.secret));
    if (p.inbox) {
      const down = p.mode === "fail";
      const b = el("button", down ? "Bring inbox back up" : "Take inbox down", "quiet");
      b.onclick = act(() => api("endpoints/" + p.id, "PATCH", { mode: down ? "accept" : "fail" }));
      li.append(el("small", down ? "Now answering 500 (down)." : "Now answering 200 (up)."), b);
    }
    return li;
  }));
}

function renderEvents(s) {
  $("#events").replaceChildren(...(s.events.length ? s.events.map((e) => {
    const li = el("li", "", e.status);
    const label = { delivered: "Delivered", failed: "Failed", pending: e.tries ? "Retrying" : "Sending" }[e.status];
    li.append(el("strong", label), " " + e.type, el("small", `${e.id}, created ${time(e.created)}`));
    const track = el("div", "", "track");
    track.setAttribute("aria-label", `${e.attempts.length} attempts made`);
    for (let i = 0; i < Math.max(s.maxAttempts, e.attempts.length); i++) {
      const a = e.attempts[i];
      track.append(el("span", "", a ? (a.error ? "n" : "y") : ""));
    }
    li.append(track);
    e.attempts.forEach((a) => li.append(el("small", `${time(a.at)}: ${a.error || "answered " + a.code} (${a.ms} ms)`)));
    if (e.received.length) li.append(el("small", "Test inbox confirmed the signature is valid."));
    if (e.canRetry) {
      li.append(el("small", "Next attempt at " + time(e.next_at)));
      const button = el("button", "Retry now", "quiet");
      button.onclick = act(async () => {
        await api(`events/${e.id}/retry`, "POST", { scheduledAt: e.next_at });
        say("Retry queued.");
      });
      li.append(button);
    } else if (e.status !== "pending") {
      const b = el("button", "Resend", "quiet");
      b.onclick = act(() => api(`events/${e.id}/resend`, "POST"));
      li.append(b);
    }
    return li;
  }) : [el("li", "Nothing sent yet. Enter a webhook URL or add a test inbox.")]));
}

async function refresh() {
  clearTimeout(timer);
  if (!key) return;
  const currentKey = key;
  const id = ++refreshId;
  const isCurrent = () => id === refreshId && key === currentKey;
  try {
    const state = await api("state", "GET", undefined, currentKey);
    if (!isCurrent()) return;
    render(state);
    connection("live", "Live");
    $("#updated").textContent = "Updated " + time(Date.now());
  }
  catch (e) {
    if (!isCurrent()) return;
    if (e.status === 401) { forget(); say("That workspace has expired. Create a new one."); return; }
    connection("offline", "Reconnecting");
  }
  if (isCurrent()) timer = setTimeout(refresh, 2000);
}

function forget() {
  key = null;
  store.set(null);
  clearTimeout(timer);
  seen = seenEndpoints = "";
  endpoints = [];
  $("#send").reset();
  $("#saved-destinations").replaceChildren();
  $("#endpoints").replaceChildren();
  $("#events").replaceChildren();
  $("#key").textContent = "";
  $("#updated").textContent = "";
  renderOverview({total: 0, queued: 0, retrying: 0, delivered: 0, failed: 0, nextRetryAt: null});
  connection("connecting", "Connecting");
  show();
}

$("#create").onclick = act(async () => { key = (await api("workspaces", "POST")).apiKey; store.set(key); show(); });
$("#forget").onclick = forget;
$("#addInbox").onclick = act(async () => {
  const endpoint = await api("endpoints", "POST", { inbox: true });
  if (!$("#send-to").value.trim()) $("#send-to").value = endpoint.id;
});
$("#addUrl").onsubmit = act(async (ev) => {
  const endpoint = await api("endpoints", "POST", { url: ev.target.elements.url.value });
  $("#send-to").value = endpoint.url;
  ev.target.reset();
});

function destinationFor(value) {
  const saved = endpoints.find(p => p.id === value || p.url === value);
  if (saved) return saved;
  let url;
  try { url = new URL(value); } catch { throw new Error("Enter an HTTPS webhook URL or choose a saved destination."); }
  if (url.protocol !== "https:") throw new Error("The webhook URL must start with https://.");
  return endpoints.find(p => !p.inbox && new URL(p.url).href === url.href) ?? api("endpoints", "POST", { url: value });
}

$("#send").onsubmit = act(async (ev) => {
  const fields = ev.target.elements;
  const destination = fields.destination.value.trim();
  const type = fields.type.value;
  const activeKey = key;
  let data;
  try { data = JSON.parse(fields.data.value); } catch { throw new Error("Data is not valid JSON. Check quotes and commas."); }
  const endpoint = await destinationFor(destination);
  if (key !== activeKey) return;
  await api("events", "POST", { endpointId: endpoint.id, type, data }, activeKey);
  say("Event queued.");
});
show(); refresh();
