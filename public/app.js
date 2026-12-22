const $ = (s) => document.querySelector(s);
const store = { get() { try { return localStorage.getItem("relayKey"); } catch { return null; } },
  set(v) { try { v ? localStorage.setItem("relayKey", v) : localStorage.removeItem("relayKey"); } catch {} } };
let key = store.get(), timer, seen = "";

async function api(path, method = "GET", body) {
  const res = await fetch("/api/" + path, { method, headers: { ...(key && { authorization: "Bearer " + key }), "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "The request failed. Try again."), { status: res.status });
  return data;
}
const say = (t) => { $("#msg").textContent = t; };
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
const act = (fn) => async (ev) => { ev?.preventDefault(); try { say(""); await fn(ev); await refresh(); } catch (e) { say(e.message); } };
const time = (t) => new Date(t).toLocaleTimeString();

function show() {
  $("#start").hidden = !!key; $("#app").hidden = !key;
  if (!key) return;
  $("#key").textContent = key;
  $("#curl").textContent = `curl -X POST ${location.origin}/api/events \\\n  -H "Authorization: Bearer $RELAY_KEY" \\\n  -H "Idempotency-Key: order-1001" \\\n  -d '{"endpointId":"ep_...","type":"order.paid","data":{"orderId":"1001"}}'`;
}

function render(s) {
  const fingerprint = JSON.stringify(s);
  if (fingerprint === seen) return;
  seen = fingerprint;
  const select = $("#send select"), chosen = select.value;
  select.replaceChildren(...s.endpoints.map((p) => new Option(p.inbox ? `Test inbox (${p.id})` : p.url, p.id)));
  if (s.endpoints.some((p) => p.id === chosen)) select.value = chosen;

  $("#endpoints").replaceChildren(...s.endpoints.map((p) => {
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
    if (e.status === "pending" && e.tries) li.append(el("small", "Next attempt at " + time(e.next_at)));
    if (e.status !== "pending") {
      const b = el("button", "Resend", "quiet");
      b.onclick = act(() => api(`events/${e.id}/resend`, "POST"));
      li.append(b);
    }
    return li;
  }) : [el("li", "Nothing sent yet. Add a destination, then send an event.")]));
}

async function refresh() {
  clearTimeout(timer);
  if (!key) return;
  try { render(await api("state")); }
  catch (e) {
    if (e.status === 401) { key = null; store.set(null); show(); say("That workspace has expired. Create a new one."); return; }
    say("Could not refresh. Retrying.");
  }
  timer = setTimeout(refresh, 2000);
}

$("#create").onclick = act(async () => { key = (await api("workspaces", "POST")).apiKey; store.set(key); seen = ""; show(); });
$("#forget").onclick = () => { key = null; store.set(null); clearTimeout(timer); show(); };
$("#addInbox").onclick = act(() => api("endpoints", "POST", { inbox: true }));
$("#addUrl").onsubmit = act(async (ev) => { await api("endpoints", "POST", { url: ev.target.url.value }); ev.target.reset(); });
$("#send").onsubmit = act(async (ev) => {
  const f = ev.target;
  let data;
  try { data = JSON.parse(f.data.value); } catch { throw new Error("Data is not valid JSON. Check quotes and commas."); }
  await api("events", "POST", { endpointId: f.endpointId.value, type: f.type.value, data });
});
show(); refresh();
