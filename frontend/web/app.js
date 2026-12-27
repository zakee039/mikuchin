// serve/web/app.js - the PolyStrata web app: Chat, Monitor, About. No framework, no network beyond this server.
// The Monitor tab rebuilds PR #22's dashboard idea (code-martin) on the server's own /metrics.
"use strict";

const $ = (id) => document.getElementById(id);
const ui = (source) => window.MikuchinI18n?.translate(source) || source;
const SPRITE = "web/sprite.svg";
const icon = (name, cls = "st-icon") => `<svg class="${cls}" aria-hidden="true"><use href="${SPRITE}#i-${name}"/></svg>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? "–" : Number(n).toLocaleString(undefined, {maximumFractionDigits: d, minimumFractionDigits: d}));
const kfmt = (n) => (n == null ? "–" : n >= 1000 ? `${fmt(n / 1000, n >= 10000 ? 0 : 1)}k` : fmt(n));
// a context size: 32768 -> "32K" (powers of two), else like kfmt
const ctxfmt = (n) => (n && n % 1024 === 0 ? `${fmt(n / 1024)}K` : kfmt(n));
const gb = (b, d = 1) => (b == null ? "–" : fmt(b / 1073741824, d));   // memory: binary GB, as Windows shows it

const store = {
  get(k, d) { try { const v = localStorage.getItem("strata." + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("strata." + k, JSON.stringify(v)); } catch (e) { /* private mode: in memory only */ } },
};

// ------------------------------------------------------------------ toasts
function toast(kind, title, text = "", ms = 3500, action = null) {
  const names = {info: "info", success: "check", warn: "warning", error: "error"};
  const el = document.createElement("div");
  el.className = `st-toast st-toast--${kind}`;
  el.innerHTML = `${icon(names[kind] || "info")}<div><div class="st-toast__title"></div><div class="t-text"></div></div>`;
  el.querySelector(".st-toast__title").textContent = title;
  el.querySelector(".t-text").textContent = text;
  if (action) {
    const b = document.createElement("button");
    b.className = "st-btn st-btn--secondary";
    b.style.height = "32px";
    b.style.marginLeft = "auto";
    b.textContent = action.label;
    b.onclick = () => { action.run(); el.remove(); };
    el.appendChild(b);
  }
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), ms);
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {                                   // http on another host: no async clipboard
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
  }
  if (btn) {
    const use = btn.querySelector("use");
    use.setAttribute("href", `${SPRITE}#i-check`);
    setTimeout(() => use.setAttribute("href", `${SPRITE}#i-copy`), 1500);
  }
  toast("success", "Copied to clipboard", "", 1800);
}

// ------------------------------------------------------------------ theme and tabs
// the system's theme until the user picks one (only a click is saved)
function setTheme(t, save) {
  document.documentElement.dataset.theme = t;
  if (save) try { localStorage.setItem("strata.theme", t); } catch (e) { /* ignore */ }
  $("theme-icon").setAttribute("href", `${SPRITE}#i-${t === "dark" ? "sun" : "moon"}`);
  $("dark-toggle").setAttribute("aria-checked", String(t === "dark"));
}
const flipTheme = () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
$("theme-btn").onclick = flipTheme;
$("dark-toggle").onclick = flipTheme;
setTheme(document.documentElement.dataset.theme || "light", false);
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
  let saved = null;
  try { saved = localStorage.getItem("strata.theme"); } catch (err) { /* ignore */ }
  if (!saved) setTheme(e.matches ? "dark" : "light", false);
});

let tab = "chat";
function showTab(name) {
  const previous = tab;
  tab = ["chat", "images", "video", "gallery", "characters", "monitor", "settings", "about"].includes(name) ? name : "chat";
  if(previous!==tab){
    if(previous==="images")window.MikuchinImageStudio?.deactivate?.();
    if(previous==="video")window.MikuchinVideoStudio?.deactivate?.();
    if(previous==="gallery")window.MikuchinGallery?.deactivate?.();
  }
  for (const b of document.querySelectorAll(".st-tab")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  for (const v of ["chat", "images", "video", "gallery", "characters", "monitor", "settings", "about"]) $(`view-${v}`).hidden = v !== tab;
  if (tab === "images" && !matchMedia("(max-width: 760px)").matches) $("img-natural").focus({preventScroll:true});
  if (location.hash.slice(1) !== tab) history.replaceState(null, "", tab === "chat" ? location.pathname : `#${tab}`);
  // Opening Chat on a phone should not summon the software keyboard.
  if (tab === "chat" && !matchMedia("(max-width: 760px)").matches) $("input").focus();
  if (tab === "monitor") loadMcp();
  if (tab === "settings") {loadConfig(); window.polyCharactersLoad?.(); void window.MikuchinImageApi?.refresh();
    void window.MikuchinLocalModels?.refresh();void window.MikuchinReferenceLibrary?.refresh();}
  if (tab === "images") void window.MikuchinImageStudio?.refresh();
  if (tab === "video") void window.MikuchinVideoStudio?.refresh();
  if (tab === "settings") void window.MikuchinVideoStudio?.refreshSettings();
  if (tab === "gallery") void window.MikuchinGallery?.refresh();
  if (tab === "settings") void window.MikuchinChatApi?.refresh();
  if (tab === "characters" && window.polyCharactersLoad) window.polyCharactersLoad();
  if (lastMetrics) render(lastMetrics);
  else if (tab === "about") renderAbout({}, {}, {});
}
for (const b of document.querySelectorAll(".st-tab")) b.onclick = () => showTab(b.dataset.tab);
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

// ------------------------------------------------------------------ server access
let dataGeneration = "";
let dataResetting = false;
async function applyDataReset(snapshot) {
  const marker = snapshot?.data_reset;
  if (!marker?.generation) return true;
  if (dataResetting) return false;
  if (dataGeneration === marker.generation) return true;
  let seen = "";
  try { seen = localStorage.getItem("mikuchin.data-reset-generation") || ""; } catch {}
  if (seen === marker.generation) { dataGeneration = seen; return true; }
  dataResetting = true;
  sessionV1 = false;
  messages = [];
  attachments = [];
  sessionId = "";
  window.MikuchinSecureImages?.clearCache(true);
  try {
    localStorage.removeItem("strata.chat");
    localStorage.removeItem("strata.session-id");
    if (marker.full) {
      localStorage.removeItem("strata.theme");
      localStorage.removeItem("mikuchin.image-disk-cache.v1");
    }
  } catch {}
  await window.MikuchinDiskImages?.clear();
  // Clear display and reload every module from the current backend, including
  // gallery, video, character and draft state. Retain the currently entered API key.
  try {
    localStorage.setItem("mikuchin.data-reset-generation", marker.generation);
    location.reload();
  } catch {
    renderChat();
    dataGeneration = marker.generation;
    dataResetting = false;
  }
  return false;
}
function headers(json = false) {
  const h = {};
  const key = store.get("apikey", "");
  if (key) h.Authorization = "Bearer " + key;
  if (json) h["Content-Type"] = "application/json";
  if (json && dataGeneration) h["X-Mikuchin-Data-Generation"] = dataGeneration;
  return h;
}
$("api-key").value = store.get("apikey", "");
$("api-key").onchange = () => { store.set("apikey", $("api-key").value.trim()); window.MikuchinSecureImages?.clearCache(true); toast("success", "API key saved", "Kept in this browser only."); void loadHealth().then(enableServerSessions); window.polyCharactersLoad?.(); window.MikuchinImageStudio?.refresh(); window.MikuchinChatApi?.refresh(); };

let health = {model: "strata", images: false, max_context: 0};
// Chat image generation is routed through authenticated ImageJobStore tasks.
async function loadHealth() {
  try {
    const response = await fetch("health", {headers: headers(), cache: "no-store"});
    if (!response.ok) throw Error("Health check HTTP " + response.status);
    health = await response.json();
    if (!await applyDataReset(health)) return;
    $("attach-btn").title = health.images ? "Attach a text file or a picture (or drop it here)"
                                          : "Attach a text file (or drop it here)";
    $("chat-empty-sub").dataset.model = health.model;
    const tail = window.MikuchinI18n?.translate("runs on this PC. Nothing leaves it.") || "runs on this PC. Nothing leaves it.";
    $("chat-empty-sub").textContent = `${health.model} ${tail}`;
    window.MikuchinChatApi?.refresh();
    $("tab-btn-images").hidden = !health.image_generation;
    $("tab-btn-video").hidden = !health.video_generation;
    if (location.hash === "#video" && health.video_generation && tab !== "video") showTab("video");
    if (location.hash === "#images" && health.image_generation && tab !== "images") showTab("images");
  } catch (e) {
    setTimeout(loadHealth, 2000);
  }
}

// The installed models (GET api/models).  The list is shown when there is more than one to choose from; choosing
// one switches the server to it, which stops the model in memory first and starts a new chat.
async function loadModels() {
  const sel = $("model-select");
  let models = [];
  try {
    const r = await fetch("api/models", {headers: headers()});
    if (r.ok) models = (await r.json()).models || [];
  } catch (e) { return; }
  sel.innerHTML = models.map((m) =>
    `<option value="${esc(m.id)}"${m.current ? " selected" : ""}${m.status === "unavailable" ? " disabled" : ""}>` +
    `${esc(m.display_name && m.display_name !== m.id ? `${m.display_name} (${m.id})` : m.id)}` +
    `${m.status === "unavailable" ? " - unavailable" : ""}</option>`).join("");
  sel.hidden = models.length < 2;
  sel.dataset.current = (models.find((m) => m.current) || {}).id || "";
}
$("model-select").onchange = async () => {
  const sel = $("model-select"), name = sel.value, before = sel.dataset.current;
  if (busy) { toast("warn", "Still writing", "Stop the answer first."); sel.value = before; return; }
  sel.disabled = true;
  toast("info", `Switching to ${name}`, "The model in memory is stopped first, then this one is loaded.", 8000);
  let message = "";
  try {
    const r = await fetch("api/models/load", {method: "POST", headers: headers(true), body: JSON.stringify({model: name})});
    if (!r.ok) message = ((await r.json()).error || {}).message || `the server answered ${r.status}`;
  } catch (e) { message = String(e); }
  sel.disabled = false;
  await loadHealth();
  await loadModels();
  if (message) { toast("error", "The model was not switched", message, 10000); return; }
  if (sessionV1) {
    try { await loadGlobalSampling(); } catch (e) { console.warn("Default refresh failed", e); }
  }
  messages = [];
  settings = {...globalSampling};
  if (sessionV1) { sessionId = makeSessionId(); chatProfile = "local"; chatRevision=""; window.MikuchinChatApi?.render(); store.set("session-id", sessionId); }
  saveChat();
  renderChat();
  toast("success", `${name} is loaded`, "A new chat was started.");
};

// ------------------------------------------------------------------ Monitor
const METRICS = [
  {key: "speed", label: "Speed", icon: "gauge", unit: "t/s", series: "tok_s"},
  {key: "gpu", label: "GPU load", icon: "gpu", unit: "%", series: "gpu_util", max: 100},
  {key: "vram", label: "VRAM", icon: "layers", unit: "GB", series: "gpu_mem_used"},
  {key: "temp", label: "GPU temp", icon: "thermometer", unit: "°C", series: "gpu_temp", tone: "warn"},
  {key: "power", label: "Power", icon: "bolt", unit: "W", series: "gpu_power"},
  {key: "pcie", label: "PCIe", icon: "link", unit: "", series: "gpu_pcie_rx_mb", tone: "info"},
  {key: "cpu", label: "CPU", icon: "cpu", unit: "%", series: "cpu", max: 100},
  {key: "disk", label: "Disk read", icon: "disk", unit: "MB/s", series: "disk_read_mb", tone: "info"},
];
$("metrics").innerHTML = METRICS.map((m) => `
  <div class="st-card metric-card"><div class="st-metric">
    <span class="st-metric__label">${icon(m.icon, "st-icon st-icon--sm")}${esc(m.label)}</span>
    ${m.key === "speed" ? `<div class="speed-values">
      <div><span class="st-metric__value" id="mv-speed">-</span><span class="st-metric__sub" id="ms-speed">Decode</span></div>
      <div class="speed-prefill"><span class="st-metric__value" id="mv-prefill">-</span><span class="st-metric__sub" id="ms-prefill">Prefill</span></div>
    </div>` : `<span class="st-metric__value" id="mv-${m.key}">–</span>
    <span class="st-metric__sub" id="ms-${m.key}"></span>`}
    <svg class="st-metric__spark" id="sp-${m.key}" viewBox="0 0 100 32" preserveAspectRatio="none"${m.tone ? ` data-tone="${m.tone}"` : ""}>
      <path class="area" fill="currentColor" opacity=".12"/><path class="line" fill="none" stroke="currentColor"
      stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      ${m.key === "speed" ? `<g id="sp-prefill" class="speed-prefill"><path class="area" fill="currentColor" opacity=".12"/>
        <path class="line" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"
        stroke-linecap="round" vector-effect="non-scaling-stroke"/></g>` : ""}</svg>
  </div></div>`).join("");

function spark(id, values, max) {
  const svg = $(id);
  const v = (values || []).map((x) => (x == null ? 0 : x));
  if (v.length < 2) { svg.querySelector(".line").setAttribute("d", ""); svg.querySelector(".area").setAttribute("d", ""); return; }
  const top = Math.max(max || 0, ...v, 1);
  const pts = v.map((x, i) => [(i / (v.length - 1)) * 100, 30 - (x / top) * 26]);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("");
  svg.querySelector(".line").setAttribute("d", line);
  svg.querySelector(".area").setAttribute("d", `${line}L100,32L0,32Z`);
}
function setMetric(key, value, unit, sub) {
  $(`mv-${key}`).innerHTML = value == null ? "–" : `${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}`;
  $(`ms-${key}`).textContent = ui(sub || "");
}

let lastMetrics = null, metricsFailures = 0, keyWarned = false, mcpTick = 0;
let nativeHealthTick=0;
let lastNativeHealth=null,lastNativeHealthAt=0,lastMetricsAt=0;
let reqShowAll = false;   // the Monitor's request table: the last 12, or every one the server keeps (issue #35)
async function pollNativeHealthStage(){
  try{
    const response=await fetch("health",{headers:headers(),cache:"no-store"});
    if(response.status===401)return {auth:true};
    const snapshot=await response.json();
    if(snapshot.component!=="mikuchin-gateway")return {ok:false};
    if(!await applyDataReset(snapshot))return {ok:false};
    lastNativeHealth=snapshot;lastNativeHealthAt=Date.now();
    return {ok:true};
  }catch(_){/* Gateway may actually be offline; let metrics handle it. */}
  return {ok:false};
}
function paintHeaderStatus({auth=false}={}){
  const now=Date.now();
  const metrics=now-lastMetricsAt<6000?lastMetrics:null;
  const native=now-lastNativeHealthAt<7000?lastNativeHealth:null;
  const status=window.MikuchinHeaderStatus?.resolve({
    metrics,health:native,networkFailed:metricsFailures>=3,unauthorized:auth
  }) || {state:"idle",text:"连接中…",imageCount:0};
  setPill(status.state,status.text);
  const indicator=$("pill-image");
  indicator.hidden=!status.imageCount;
  $("pill-image-text").textContent=status.imageCount ? "生图 "+status.imageCount : "";
}
async function poll() {
  let auth=false,metricsOkay=false;
  try {
    const r = await fetch(reqShowAll ? "metrics?requests=all" : "metrics", {headers: headers()});
    if (r.status === 401) {
      auth=true;
      if (!keyWarned) { keyWarned = true; toast("warn", "API key needed", "This server needs a key: add it under Settings.", 6000); }
    } else if (r.ok) {
      lastMetrics = await r.json();
      lastMetricsAt=Date.now();
      metricsOkay=true;
      metricsFailures = 0;
      render(lastMetrics);
    }
  }catch(_){/* Native health can still be available after intentional model unload. */}
  if(++nativeHealthTick%2===0 || !metricsOkay) {
    const sample=await pollNativeHealthStage();
    if(sample.auth)auth=true;
  }
  if(!metricsOkay && !auth){
    const healthFresh=Date.now()-lastNativeHealthAt<7000;
    metricsFailures=healthFresh?0:metricsFailures+1;
  }
  paintHeaderStatus({auth});
  if (tab === "monitor" && ++mcpTick % 10 === 0) loadMcp();       // server states change rarely: every 10 s
  setTimeout(poll, 1000);
}

function setPill(state, text) {
  $("pill").dataset.state = state === "error" ? "queued" : state;
  $("pill-text").textContent = ui(text);
}

function render(m) {
  const live = m.live || {}, hw = m.hardware || {}, st = m.hardware_static || {}, eng = m.engine || {}, h = m.history || {};
  const last = (m.requests || [])[0];
  if (tab === "monitor") renderMonitor(live, hw, st, eng, h, last, m.requests || [], m.totals, m.requests_kept);
  if (tab === "monitor") renderConvCache(m.conversation_cache);
  if (tab === "about" || tab === "settings") renderAbout(eng, hw, st);
}

// #596: the conversation cache - the prompt's state the engine keeps between requests (always), and the whole
// conversations it parks in RAM when "--conversation-cache-mib N" is in the run config's args (opt-in)
function since(t) {
  if (!t) return "";
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 60 ? "just now" : s < 3600 ? `${fmt(s / 60)} min ago` : `${fmt(s / 3600, 1)} h ago`;
}
function renderConvCache(c) {
  $("cc-card").hidden = !c;
  if (!c) return;                                  // an older server
  const pct = (a, b) => (b ? `${Math.min(100, (100 * a) / b)}%` : "0%");
  $("cc-bars").hidden = !c.enabled;
  if (c.enabled) {
    $("cc-slots-text").textContent = `${fmt(c.parked)} / ${fmt(c.slots)}`;
    $("cc-slots-bar").style.width = pct(c.parked, c.slots);
    const budget = c.budget_mib * 1048576;
    $("cc-mem-text").textContent = `${gb(c.bytes)} / ${gb(budget)} GB`;
    $("cc-mem-bar").style.width = pct(c.bytes, budget);
  }
  $("cc-sum").textContent = c.requests ? `${fmt(c.requests_reused)} / ${fmt(c.requests)} ${ui("requests reused")}` : "";
  const share = c.prompt_tokens ? ` (${fmt((100 * c.reused_tokens) / c.prompt_tokens)}% of all prompt tokens)` : "";
  const event = c.last_event ? `${ui(c.last_event === "parked" ? "Parked" : "Restored")} ${fmt(c.last_tokens)} tokens, ${since(c.last_at)}` : null;
  facts($("cc-facts"), [
    ["Last request", c.last_prompt != null ? `${fmt(c.last_reused || 0)} / ${fmt(c.last_prompt)} ${ui("prompt tokens reused")}` : null],
    ["Reused since start", c.requests ? `${fmt(c.reused_tokens)} tokens${share}` : null],
    ["Parked / restored", c.enabled ? `${fmt(c.parks)} / ${fmt(c.restores)}${c.evictions ? ` · ${fmt(c.evictions)} evicted` : ""}` : null],
    ["Last switch", c.enabled ? event : null],
  ]);
  $("cc-note").textContent = c.enabled
    ? ui("A request that continues a parked conversation gets its state back instead of reading it again; the oldest goes when the slots or the memory are full.")
    : ui("The engine keeps the last conversation's state, so a follow-up reads only what is new. To keep several conversations (agents taking turns), add \"--conversation-cache-mib\", \"8192\" to the run config's args (docs/DETAILS.md).");
}

function renderTotals(t) {
  if (!t || !t.requests) return "";
  const since = new Date(t.since * 1000).toLocaleString([], {weekday: "short", hour: "2-digit", minute: "2-digit"});
  const read = t.prompt_tokens - t.reused;
  const pSpeed = t.prompt_ms > 0 && read > 0 ? ` ${ui("at")} ${fmt(read / (t.prompt_ms / 1000))} tok/s` : "";
  const oSpeed = t.decode_ms > 0 && t.output_tokens > 0 ? ` ${ui("at")} ${fmt(t.output_tokens / (t.decode_ms / 1000), 1)} tok/s` : "";
  return `${ui("Since")} ${since}: ${fmt(t.requests)} ${ui("requests")} · ${fmt(read)} ${ui("prompt tokens read")}${pSpeed} (${fmt(t.reused)} ${ui("reused")}) · ` +
         `${fmt(t.output_tokens)} ${ui("written")}${oSpeed}`;
}
function renderMonitor(live, hw, st, eng, h, last, requests, totals, kept) {
  // model state
  const on = live.queued > 0 ? "queued" : live.state;
  for (const b of document.querySelectorAll("#state-badges .st-badge")) b.classList.toggle("on", b.dataset.s === on || b.dataset.s === live.state);
  const prog = $("state-progress");
  let label = "Waiting for a request", detail = "", pct = 0;
  if (live.state === "reading") {
    label = "Reading prompt";
    prog.dataset.tone = "info";
    if (live.prompt_total) {
      pct = (100 * live.prompt_read) / live.prompt_total;
      detail = `${fmt(live.prompt_read)} / ${fmt(live.prompt_total)} tokens · ${fmt(pct)}%`;
    } else {
      detail = `${fmt(live.prompt_tokens)} tokens`;
    }
  } else if (live.state === "generating") {
    label = live.phase ? ui(live.phase[0].toUpperCase() + live.phase.slice(1)) : ui("Generating");
    delete prog.dataset.tone;
    pct = live.max_tokens ? Math.min(100, (100 * live.generated) / live.max_tokens) : 0;
    detail = `${fmt(live.generated)} tokens · ${fmt(live.tok_s, 1)} tok/s`;
  } else if (last) {
    delete prog.dataset.tone;
    detail = `${ui("last:")} ${fmt(last.output_tokens)} tokens${last.decode_tok_s ? ` at ${fmt(last.decode_tok_s, 1)} tok/s` : ""}`;
  }
  $("state-label").textContent = ui(label);
  $("state-detail").textContent = detail;
  $("state-bar").style.width = `${pct}%`;

  // the eight cards
  const speed = live.state === "generating" ? live.tok_s : last ? last.decode_tok_s : null;
  setMetric("speed", speed == null ? null : fmt(speed, 1), "t/s",
            live.state === "generating" ? "Decode now" : last ? "Decode last request" : "Decode");
  const prefill = live.state !== "idle" ? live.prefill_tok_s_mean
                : last && last.prompt_ms > 0 ? Math.max(0, last.prompt_tokens - (last.reused || 0)) / (last.prompt_ms / 1000) : null;
  setMetric("prefill", prefill == null ? null : fmt(prefill), "t/s",
            live.state === "reading" ? "Prefill now" : live.state === "generating" ? "Prefill this request" : last ? "Prefill last request" : "Prefill");
  spark("sp-speed", h.tok_s);
  spark("sp-prefill", h.prefill_tok_s_mean);
  // a model split across several cards (issue #112): the cards show their total / mean / hottest, and each card's own
  const per = (f) => (hw.gpus || []).map((g) => `GPU ${g.index} ${f(g)}`).join(" · ");
  const multi = (hw.gpus || []).length > 1;
  setMetric("gpu", hw.gpu_util == null ? null : fmt(hw.gpu_util), "%",
            multi ? per((g) => (g.util == null ? "–" : `${fmt(g.util)}%`)) : st.gpu_name || (st.gpu_note ? "not available" : ""));
  spark("sp-gpu", h.gpu_util, 100);
  setMetric("vram", hw.gpu_mem_used == null ? null : gb(hw.gpu_mem_used), hw.gpu_mem_total ? `/ ${gb(hw.gpu_mem_total, 0)} GB` : "GB",
            multi ? per((g) => (g.mem_used == null ? "–" : `${gb(g.mem_used)} GB`))
                  : eng.expert_slots ? `${fmt(eng.expert_slots)} experts cached` : (st.gpu_note ? "not available on Windows AMD yet" : ""));
  spark("sp-vram", h.gpu_mem_used, hw.gpu_mem_total);
  setMetric("temp", hw.gpu_temp == null ? null : fmt(hw.gpu_temp), "°C",
            multi ? per((g) => (g.temp == null ? "–" : `${fmt(g.temp)}°`)) : "");
  spark("sp-temp", h.gpu_temp, 90);
  setMetric("power", hw.gpu_power == null ? null : fmt(hw.gpu_power), "W", hw.gpu_power_limit ? `${ui("of")} ${fmt(hw.gpu_power_limit)} ${ui("W limit")}` : "");
  spark("sp-power", h.gpu_power, hw.gpu_power_limit);
  const gen = hw.gpu_pcie_gen_max || hw.gpu_pcie_gen;
  setMetric("pcie", gen ? `Gen${gen}` : null, hw.gpu_pcie_width ? `x${hw.gpu_pcie_width}` : "",
            hw.gpu_pcie_rx_mb == null ? "" : `${ui("to GPU")} ${fmt(hw.gpu_pcie_rx_mb, hw.gpu_pcie_rx_mb < 10 ? 1 : 0)} MB/s` +
            (hw.gpu_pcie_gen && gen && hw.gpu_pcie_gen < gen ? ` · ${ui("idle")} Gen${hw.gpu_pcie_gen}` : ""));
  spark("sp-pcie", h.gpu_pcie_rx_mb);
  setMetric("cpu", hw.cpu == null ? null : fmt(hw.cpu), "%", st.threads ? `${st.cores ? `${st.cores} ${ui("cores")} · ` : ""}${st.threads} threads` : "");
  spark("sp-cpu", h.cpu, 100);
  if (hw.disk_read_mb == null) {
    setMetric("disk", null, "", st.psutil ? "" : "needs psutil (setup installs it)");
  } else {
    const big = hw.disk_read_mb >= 1000;
    setMetric("disk", big ? fmt(hw.disk_read_mb / 1024, 2) : fmt(hw.disk_read_mb, hw.disk_read_mb < 10 ? 1 : 0), big ? "GB/s" : "MB/s",
              hw.disk_write_mb == null ? "" : `${ui("write")} ${fmt(hw.disk_write_mb, 1)} MB/s`);
  }
  spark("sp-disk", h.disk_read_mb);

  // context fill: the running request, else the last one
  const ctx = eng.max_context || 0;
  let used = 0;
  if (live.state !== "idle") used = (live.prompt_tokens || 0) + (live.generated || 0);
  else if (last) used = (last.prompt_tokens || 0) + (last.output_tokens || 0);
  const frac = ctx ? Math.min(1, used / ctx) : 0;
  $("ctx-fill").setAttribute("stroke-dasharray", `${(235.6 * frac).toFixed(1)} 314.2`);
  $("ctx-fill").style.opacity = 235.6 * frac >= 3 ? "1" : "0";         // a near-zero arc would draw just its round cap
  $("ctx-pct").textContent = `${Math.round(frac * 100)}%`;
  $("ctx-sub").textContent = ctx ? `${kfmt(used)} / ${ctxfmt(ctx)}` : "–";
  const cacheBytes = (eng.expert_cache_mib || 0) * 1048576;
  $("slots-text").textContent = eng.expert_slots ? `${fmt(eng.expert_slots)} · ${gb(cacheBytes)} GB` : "–";
  $("slots-bar").style.width = hw.gpu_mem_total ? `${Math.min(100, (100 * cacheBytes) / hw.gpu_mem_total)}%` : "0%";
  $("ram-text").textContent = hw.ram_total ? `${gb(hw.ram_used)} / ${gb(hw.ram_total, 0)} GB` : "–";
  const ramPct = hw.ram_total ? (100 * hw.ram_used) / hw.ram_total : 0;
  $("ram-bar").style.width = `${ramPct}%`;
  if (ramPct > 92) $("ram-progress").dataset.tone = "danger"; else delete $("ram-progress").dataset.tone;
  $("temp-text").textContent = hw.gpu_temp == null ? "–" : `${fmt(hw.gpu_temp)} °C`;
  $("temp-bar").style.width = hw.gpu_temp == null ? "0%" : `${Math.min(100, hw.gpu_temp)}%`;

  // recent requests
  const body = $("req-body");
  if (!requests.length) {
    body.innerHTML = `<tr><td colspan="9" class="muted">No requests yet</td></tr>`;
  } else {
    const badge = {stop: ["", "Done"], length: ["", "Max tokens"], cancel: ["st-badge--queued", "Stopped"],
                   disconnect: ["st-badge--queued", "Closed"], error: ["st-badge--error", "Error"]};
    body.innerHTML = requests.slice(0, reqShowAll ? requests.length : 12).map((r) => {
      const [cls, text] = badge[r.finish] || ["", r.finish || "–"];
      const t = new Date(r.time * 1000).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"});
      const proj = r.projection == null ? "" : ` <span class="st-badge${r.projection ? " st-badge--reading" : ""}" title="experimental speed projection ${r.projection ? "on" : "off"}">${r.projection ? "ESP" : "stock"}</span>`;
      // #588: the VRAM share; the PCIe share (--pcie-frac) beside it when there is one
      const hit = r.hit_rate == null ? "–" : `${(r.hit_rate * 100).toFixed(1)}%` +
        (r.pcie_share ? ` <span class="muted" title="routed experts the GPU read over PCIe (--pcie-frac) or another GPU computed">+${(r.pcie_share * 100).toFixed(1)}% PCIe</span>` : "");
      // Reused tokens are not prefetched again. Match the Monitor's existing Prefill metric.
      const fresh = r.prompt_tokens == null ? null : Math.max(0, r.prompt_tokens - (r.reused || 0));
      const prefillRate = fresh > 0 && r.prompt_ms > 0 ? fresh / (r.prompt_ms / 1000) : null;
      return `<tr><td>${esc(t)}</td><td><span class="st-badge ${cls}">${esc(ui(text))}</span>${proj}</td><td class="num">${fmt(r.prompt_tokens)}</td>
        <td class="num">${fmt(r.reused)}</td><td class="num">${fmt(r.output_tokens)}</td><td class="num">${fmt(prefillRate)}</td><td class="num">${fmt(r.decode_tok_s, 1)}</td>
        <td class="num">${hit}</td><td class="num">${fmt(r.duration_s, 1)} s</td></tr>`;
    }).join("");
  }
  const all = $("req-all");
  kept = kept == null ? requests.length : kept;
  all.hidden = kept <= 12;
  all.textContent = reqShowAll ? ui("Show fewer") : `${ui("Show all")} (${kept})`;
  $("req-wrap").classList.toggle("all", reqShowAll);
  $("req-totals").textContent = renderTotals(totals);
}

function facts(el, rows) {
  el.innerHTML = rows.filter((r) => r[1] != null && r[1] !== "").map(([k, v, copy]) =>
    `<dt>${esc(ui(k))}</dt><dd>${copy ? `<code>${esc(v)}</code><button class="st-btn st-btn--icon" data-copy="${esc(v)}" aria-label="Copy">${icon("copy")}</button>` : esc(v)}</dd>`).join("");
}
// INFO cvec=project:4-44[:singleL] | add:A-B | 0
function projectionText(c) {
  if (!c || c === "0" || c === 0) return null;
  const [mode, range, single] = String(c).split(":");
  const [a, b] = (range || "").split("-");
  return `${mode === "project" ? "Projection" : "Additive"} control vector on layers ${a}–${b}` +
         `${single ? ` (layer ${single.replace("single", "")}'s direction)` : ""}. Per chat in Sampling. Its package ` +
         "describes the vector as a refusal-direction projection; measure the speed yourself";
}
function renderAbout(eng, hw, st) {
  const kv = {int8: "8-bit", q4_0: "4-bit (Hadamard-rotated)", fp16: "16-bit"}[eng.kv] || eng.kv;
  const v = window.MIKUCHIN_VERSIONS;
  facts($("facts-engine"), [
    ["Main program version", `Mikuchin v${v.main}`],
    ["Desktop launcher version", `v${v.launcher}`],
    ["Android client version", `v${v.android}`],
    ["Model", eng.model],
    // Immutable build metadata; the live health/metrics requests may take
    // seconds or temporarily fail, but must not alter the displayed version.
    ["Engine", `PolyStrata ${v.polystrata}`],
    ["Context", eng.max_context ? `${fmt(eng.max_context)} tokens` : null],
    ["KV cache", kv ? `${kv}${eng.kv_resident ? `, streamed: ${fmt(eng.kv_resident)} positions per layer in VRAM, the rest in RAM` : ", all in VRAM"}` : null],
    ["Experts in VRAM", eng.expert_slots ? `${fmt(eng.expert_slots)} (${gb((eng.expert_cache_mib || 0) * 1048576)} GB)` : null],
    ["Speculation", eng.spec ? `MTP drafts up to ${Math.max(0, (eng.mtp_max || eng.spec) - 1)} tokens${eng.lookup ? ", prompt lookup on" : ""}` : null],
    ["Images", eng.images ? "on" : "off"],
    ["Experimental speed projection", projectionText(eng.cvec)],
  ]);
  facts($("facts-hw"), [
    ["GPU", st.gpu_name ? `${st.gpu_name}${hw.gpu_mem_total ? `, ${gb(hw.gpu_mem_total, 0)} GB` : ""}` : (st.gpu_note || "not readable (NVML)")],
    ["CPU", st.cpu_name ? `${st.cpu_name}${st.threads ? `, ${st.threads} threads` : ""}` : null],
    ["RAM", hw.ram_total ? `${gb(hw.ram_total, 0)} GB` : null],
  ]);
  const base = location.origin;
  facts($("facts-api"), [
    ["OpenAI base URL", `${base}/v1`, true],
    ["Anthropic base URL", base, true],
    ["Model name", eng.model, true],
  ]);
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-copy]");
  if (b) copyText(b.dataset.copy, b);
});
$("req-all").addEventListener("click", () => { reqShowAll = !reqShowAll; if (lastMetrics) render(lastMetrics); });

// ------------------------------------------------------------------ MCP servers (GET /mcp)
// Tools from the MCP servers in the run config: the chat offers them to the model (opt-in per request,
// "strata_mcp": true, which only this page sends); the Monitor lists the servers and what they offer.
let mcpInfo = {servers: [], tools: 0}, mcpRetry = null;
async function loadMcp() {
  try {
    const r = await fetch("mcp", {headers: headers()});
    if (!r.ok) return;
    mcpInfo = await r.json();
  } catch (e) { return; /* an older server: no MCP */ }
  renderMcp();
  clearTimeout(mcpRetry);                          // right after the start, servers may still be starting (npx downloads)
  if ((mcpInfo.servers || []).some((s) => s.status === "starting")) mcpRetry = setTimeout(loadMcp, 3000);
}
const MCP_STATE = {ready: ["st-badge--generating", "Connected"], starting: ["st-badge--reading", "Starting"],
                   failed: ["st-badge--error", "Failed"], stopped: ["st-badge--queued", "Stopped"], idle: ["", "Waiting"]};
function renderMcp() {
  const servers = mcpInfo.servers || [];
  $("mcp-card").hidden = !servers.length;
  $("mcp-row").hidden = !servers.length;
  const ready = servers.filter((s) => s.status === "ready" || s.status === "stopped");
  $("mcp-sum").textContent = servers.length ? `${fmt(mcpInfo.tools)} tools · ${ready.length} of ${servers.length} servers connected` : "";
  $("mcp-row-sub").textContent = mcpInfo.tools ? `${fmt(mcpInfo.tools)} tools from ${ready.map((s) => s.name).join(", ")}; the model calls them when it decides to`
                                               : "no server is connected yet (see the Monitor)";
  $("mcp-list").innerHTML = servers.map((s) => {
    const [cls, text] = MCP_STATE[s.status] || ["", s.status];
    const info = s.info && s.info.name ? ` · ${s.info.name}${s.info.version ? ` ${s.info.version}` : ""}` : "";
    return `<div class="mcp-server"><div class="mcp-server__head"><span class="st-badge ${cls}">${esc(text)}</span>` +
      `<strong>${esc(s.name)}</strong><span class="muted small">${esc(s.transport)} · ${fmt(s.tools.length)} tools${esc(info)}</span></div>` +
      (s.error ? `<div class="msg-error">${esc(s.error)}</div>` : "") +
      (s.tools.length ? `<div class="mcp-server__tools">${s.tools.map((t) => `<span class="chip" title="${esc(t.description || "")}">${esc(t.tool)}</span>`).join("")}</div>` : "") +
      `</div>`;
  }).join("");
}

// ------------------------------------------------------------------ Model settings (GET / POST /config, #564)
// A few documented keys of the run config (strata-<model>.json), for every client, from the next start on.  The
// server lists them, checks every value and keeps every other key of the file as it is.
let cfgKeys = [];
async function loadConfig() {
  let r;
  try { r = await fetch("config", {headers: headers()}); } catch (e) { return; }
  if (!r.ok) { $("cfg-card").hidden = true; return; }       // no run config, an older server, or no key yet
  const c = await r.json();
  cfgKeys = c.keys || [];
  $("cfg-file").textContent = c.file || "";
  $("cfg-form").innerHTML = cfgKeys.map((k, i) => {
    const id = `cfg-${i}`, v = k.value;
    let input;
    if (k.kind === "bool" || k.kind === "enum") {
      const opts = k.kind === "bool" ? [["true", "on"], ["false", "off"]] : k.choices.map((x) => [x, x]);
      const cur = v == null ? "" : String(v);
      input = `<select class="st-input" id="${id}"><option value=""${cur === "" ? " selected" : ""}>default</option>` +
        opts.map(([val, text]) => `<option value="${esc(val)}"${cur === val ? " selected" : ""}>${esc(text)}</option>`).join("") + `</select>`;
    } else {
      const text = v == null ? "" : Array.isArray(v) ? v.join(", ") : String(v);
      input = `<input class="st-input" id="${id}" ${k.kind === "number" ? 'type="number" step="any" min="0"' : 'type="text"'} ` +
        `value="${esc(text)}" placeholder="default" autocomplete="off">`;
    }
    return `<label for="${id}" title="${esc(k.help)}">${esc(k.help)}<code>${esc(k.key)}</code></label>${input}`;
  }).join("");
  $("cfg-card").hidden = false;
}
function configValue(k, el) {
  const s = el.value.trim();
  if (s === "") return null;
  if (k.kind === "bool") return s === "true";
  if (k.kind === "number") return Number(s);
  return s;                                         // enum, or names (the server splits them at commas)
}
$("cfg-save").addEventListener("click", async () => {
  const set = {};
  cfgKeys.forEach((k, i) => {
    const v = configValue(k, $(`cfg-${i}`));
    const old = Array.isArray(k.value) ? k.value.join(", ") : k.value;
    if (JSON.stringify(v) !== JSON.stringify(old ?? null)) set[k.key] = v;
  });
  if (!Object.keys(set).length) { $("cfg-msg").textContent = "Nothing changed."; return; }
  try {
    const r = await fetch("config", {method: "POST", headers: headers(true), body: JSON.stringify({set})});
    const b = await r.json();
    if (!r.ok) throw new Error((b.error || {}).message || `HTTP ${r.status}`);
    $("cfg-msg").textContent = b.changed.length
      ? `Saved (${b.changed.join(", ")}); the earlier file is ${b.file}.bak. Start the model again to use it.` : "Nothing changed.";
    loadConfig();
  } catch (e) {
    $("cfg-msg").textContent = "";
    toast("error", "Not saved", String(e.message || e), 6000);
  }
});

// ------------------------------------------------------------------ Markdown (escaped first, then formatted)
function inline(s) {
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, "$1<em>$2</em>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code class="inline">${esc(codes[+i])}</code>`);
}
function codeBlock(lang, code) {
  return `<div class="st-code"><div class="st-code__head"><span>${esc(lang || "code")}</span>` +
    `<button class="st-btn st-btn--icon" data-code-copy aria-label="Copy code">${icon("copy")}</button></div>` +
    `<pre><code>${esc(code)}</code></pre></div>`;
}
function blocks(text) {
  const out = [], lines = text.split("\n");
  let para = [], list = null;
  const flushPara = () => { if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; };
  const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`); list = null; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if (!l.trim()) { flushPara(); flushList(); continue; }
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) { flushPara(); flushList(); out.push(`<${m[1].length <= 2 ? "h3" : "h4"}>${inline(m[2])}</${m[1].length <= 2 ? "h3" : "h4"}>`); continue; }
    if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(l)) { flushPara(); flushList(); out.push("<hr>"); continue; }
    if ((m = l.match(/^>\s?(.*)$/))) { flushPara(); flushList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); continue; }
    if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      flushPara(); flushList();
      const cells = (row) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
      let html = `<table><thead><tr>${cells(l).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>`;
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) html += `<tr>${cells(lines[i++]).map((c) => `<td>${c}</td>`).join("")}</tr>`;
      i--;
      out.push(html + "</tbody></table>");
      continue;
    }
    if ((m = l.match(/^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/))) {
      flushPara();
      const tag = m[1] ? "ol" : "ul";
      if (!list || list.tag !== tag) { flushList(); list = {tag, items: []}; }
      list.items.push(m[2]);
      continue;
    }
    if (list && /^\s{2,}\S/.test(l)) { list.items[list.items.length - 1] += " " + l.trim(); continue; }
    flushList();
    para.push(l);
  }
  flushPara(); flushList();
  return out.join("");
}
function markdown(text) {
  let html = "", rest = text;
  for (;;) {
    const m = rest.match(/(^|\n)```([^\n`]*)\n/);
    if (!m) { html += blocks(rest); break; }
    html += blocks(rest.slice(0, m.index));
    rest = rest.slice(m.index + m[0].length);
    const end = rest.match(/(^|\n)```[ \t]*(\n|$)/);
    if (!end) { html += codeBlock(m[2].trim(), rest); break; }         // still streaming
    html += codeBlock(m[2].trim(), rest.slice(0, end.index));
    rest = rest.slice(end.index + end[0].length);
  }
  return html;
}

// ------------------------------------------------------------------ Chat
// The sampling shown until the user changes it is the model card's thinking set. Untouched, the page sends NO sampling
// fields: the server picks the card's set for the request's thinking state (thinking 1.0 / 0.95 / 20, not thinking
// 0.7 / 0.8 / 20 with a presence penalty). Before 0.1.45 the page sent 0.6 itself; a stored 0.6 with the other two
// values untouched counts as "not set" too.
// The UI alone chooses the per-request thinking budget; the backend config has no separate cap.
const THINKING_BUDGET_TOKENS = Object.freeze({none: 0, low: 1024, medium: 4096, high: 16388});
const thinkingBudget = (s) => s.thinking === "none" ? 0 : s.budget;
const DEFAULTS = {thinking: "low", budget: 1024, temperature: 1.0, top_p: 0.95, top_k: 20, max: "", seed: "", show: true, esp: true, mcp: true};
const OLD_DEFAULT_TEMPERATURE = 0.6;
let globalSampling = {...DEFAULTS}; // server-owned defaults, shared by browsers and devices
function samplingUntouched(s) {
  const t = +s.temperature;
  return (t === DEFAULTS.temperature || t === OLD_DEFAULT_TEMPERATURE) && +s.top_p === DEFAULTS.top_p && +s.top_k === DEFAULTS.top_k;
}
// Settings belong to the server conversation, never a local browser.
let settings = {...DEFAULTS};
if (samplingUntouched(settings)) settings.temperature = DEFAULTS.temperature;
let messages = []; // V1 starts with server-owned records; old browser-only chats are intentionally discarded.
// V1: browser storage is a fallback; the server owns durable conversation records.
// getRandomValues is permitted on plain HTTP (including Tailscale IP addresses).
// crypto.randomUUID() requires a secure context and silently broke "New chat"
// outside localhost/HTTPS. SessionV1 expects 32 lowercase hexadecimal chars.
const makeSessionId = () => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
};
let chatProfile = "local", chatRevision = "";
let sessionId = store.get("session-id", ""); // purely a pointer to a server-side conversation
let sessionV1 = false;
let sessionSaveChain = Promise.resolve();
function safeChat() {
  return messages.map((m) => ({...m,
    images: (m.images || []).map((i) => ({name: i.name})),
    files: (m.files || []).map((f) => ({name: f.name}))}));
}
async function refreshSessionPicker() {
  if (!sessionV1) return [];
  const r = await fetch("v1/strata/sessions", {headers: headers()});
  if (!r.ok) throw new Error("Unable to retrieve server chat history");
  const list = (await r.json()).sessions || [];
  const picker = $("session-picker");
  picker.replaceChildren();
  const current = sessionId;
  if (current && !list.some((s) => s.id === current))
    list.unshift({id: current, title: "New chat"});
  for (const s of list) {
    const option = new Option(s.title || "New chat", s.id);
    picker.add(option);
  }
  if (current) picker.value = current;
  picker.hidden = true;
  renderHistorySidebar(list);
  return list;
}
async function loadServerChat(id) {
  const r = await fetch("v1/strata/sessions/" + encodeURIComponent(id), {headers: headers()});
  if (!r.ok) throw new Error("Chat was not found");
  const saved = await r.json();
  messages = saved.web_messages?.length ? saved.web_messages : (saved.api_messages || [])
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({role: m.role, text: typeof m.content === "string" ? m.content :
      (Array.isArray(m.content) ? m.content.filter((p) => p.type === "text").map((p) => p.text).join("\n") : ""),
      time: Date.now()}));
  sessionId = id;
  chatProfile = saved.chat_profile || "local"; chatRevision=saved.chat_revision||"";
  window.MikuchinChatApi?.render();
  settings = {...DEFAULTS, ...(saved.sampling || {})};
  store.set("session-id", id);
  store.set("chat", safeChat()); // do not put base64 images in browser storage
  renderChat();
  await refreshSessionPicker();
  window.polyCharacterRefresh?.();
}
async function refreshCurrentSampling() {
  if (!sessionV1 || !sessionId) return;
  const id = sessionId;
  const r = await fetch("v1/strata/sessions/" + encodeURIComponent(id), {headers: headers()});
  if (r.status === 404) return; // New conversation has not been saved yet.
  if (!r.ok) throw Error("Cannot read conversation sampling: HTTP " + r.status);
  const record = await r.json();
  if (sessionId === id) settings = {...DEFAULTS, ...(record.sampling || {})};
}
async function loadGlobalSampling() {
  const r = await fetch("v1/strata/sampling-default", {headers: headers(), cache: "no-store"});
  if (!r.ok) throw Error("Could not load default sampling: HTTP " + r.status);
  const data = await r.json();
  globalSampling = {...DEFAULTS, ...(data.sampling || {})};
  if (!messages.length) settings = {...globalSampling};
}
async function enableServerSessions() {
  if (dataResetting) return;
  try {
    const r = await fetch("v1/strata/sessions", {headers: headers()});
    if (r.status === 401) { toast("warn", "History needs API key", "Enter the local API key under Settings to access saved conversations.", 6500); return; }
    if (!r.ok) return;
    sessionV1 = true;
    try { await loadGlobalSampling(); }
    catch (e) { console.warn("Server sampling defaults unavailable", e); }
    const list = (await r.json()).sessions || [];
    $("session-sidebar").hidden = false;
    // Old browser chats deliberately aren't migrated; only server records are authoritative.
    if (sessionId && list.some((s) => s.id === sessionId)) {
      await loadServerChat(sessionId);
    } else if (!messages.length && list.length) {
      await loadServerChat(list[0].id);
    } else if (!list.length || !sessionId) {
      sessionId = makeSessionId(); chatProfile = "local"; chatRevision=""; window.MikuchinChatApi?.render();
      store.set("session-id", sessionId);
      await window.polyCharacterNewSession?.();
    }
    await refreshSessionPicker();
    window.polyCharacterRefresh?.();
    window.MikuchinChatApi?.render();
  } catch (e) {
    console.warn("Server chat history unavailable; keeping browser fallback", e);
  }
}
$("session-picker").onchange = async () => {
  if (!detachNativeTurnForNavigation()) {
    toast("warn", "Finish the response before switching chats");
    $("session-picker").value = sessionId; return;
  }
  const next = $("session-picker").value;
  if (!next || next === sessionId) return;
  try { await sessionSaveChain; await loadServerChat(next); }
  catch (e) { toast("error", "Could not open chat", String(e)); $("session-picker").value = sessionId; }
};
let attachments = [];                 // {name, url}
let busy = null;                      // {controller, msg, cutoff?}

function detachNativeTurnForNavigation() {
  if (!busy)return true;
  if (!busy.msg?.native_turn_id)return false; // Legacy stream still owns its UI.
  // Never abort a submitted native image/tool request just because a user
  // opens another conversation. The old Turn is already server-persisted and
  // is resumed read-only when the user returns.
  busy.msg.native_stream_active=false;
  busy.msg.native_detached=true;
  saveChat();
  busy=null;
  setBusy(false);
  return true;
}

function saveChat() {
  if (dataResetting) return;
  const snapshot = messages.map((m) => ({...m, images: (m.images || []).map((i) => ({...i})),
    files: (m.files || []).map((f) => ({...f}))}));
  store.set("chat", safeChat()); // fallback remains small; full images and files are stored by the server
  if (sessionV1 && sessionId && snapshot.length) {
    const id = sessionId;
    const generation = dataGeneration;
    sessionSaveChain = sessionSaveChain.then(async () => {
      if (dataResetting || generation !== dataGeneration) return;
      const r = await fetch("v1/strata/sessions", {
        method: "POST", headers: headers(true), body: JSON.stringify({id, web_messages: snapshot})});
      if (!r.ok) throw new Error("HTTP " + r.status);
    }).catch((e) => { console.warn("Server chat save failed; browser backup kept", e); });
  }
}
function timeStr(t) { return new Date(t).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"}); }

// ------------------------------------------------------------------ swipes
// Each assistant message carries its own variants. m.text/m.reasoning/m.tools/m.meta always hold the
// *current* one; m.swipes[m.swipeIndex] mirrors it, so navigating is just save-current / load-target.
// Regenerating discards any variants after the current one and appends the new one at the end.
function swipeInit(m) {
  if (!Array.isArray(m.swipes) || !m.swipes.length) {
    m.swipes = [{text: m.text || "", reasoning: m.reasoning || "", tools: m.tools || null, meta: m.meta || null}];
    m.swipeIndex = 0;
  }
}
function swipeSnapshot(m) {
  return {text: m.text || "", reasoning: m.reasoning || "", tools: m.tools || null, meta: m.meta || null, chat_model: m.chat_model || null};
}
function swipeSave(m) {
  swipeInit(m);
  m.swipes[m.swipeIndex] = swipeSnapshot(m);
}
function swipeLoad(m) {
  swipeInit(m);
  const s = m.swipes[m.swipeIndex] || {};
  m.text = s.text || ""; m.reasoning = s.reasoning || ""; m.tools = s.tools || null; m.meta = s.meta || null; m.chat_model=s.chat_model||null;
  m.thinkSecs = null; m.stopped = false; m.error = null; m.limit = null;
}

// The streaming itself, shared by send() and regenerateMessage(). On abort it sets m.stopped and returns
// normally (so the caller can still save the partial answer); on any other error it rethrows.
async function streamInto(m, el, signal) {
  // A different device may have edited this conversation's sampling.
  // Always get the server's latest settings before beginning inference.
  try { await refreshCurrentSampling(); } catch (e) { console.warn("Sampling refresh failed", e); }
  const stateless=window.polyIsStateless?.()===true;
  const history=apiMessages();
  // Stateless is a persona/memory boundary, NOT a conversation-history reset.
  // Keep every turn in this session, including preceding tool calls, so that
  // follow-ups such as "再生成一张二次元的" retain their original subject.
  const assembledMessages=history;
  if(stateless && !assembledMessages.some(x=>x.role==="user"))
    throw Error("无状态模式需要本次用户输入");
  const roleSystem = stateless ? null : await window.polyCharacterPrompt?.(assembledMessages);
  const workflowInitPending = roleSystem?.workflowInitPending === true;
  const workflowSessionId = sessionId;
  // Workflow bookkeeping is never part of OpenAI-compatible message JSON.
  if (roleSystem) assembledMessages.unshift({role: roleSystem.role, content: roleSystem.content});
  const body = {model: health.model, messages: assembledMessages, stream: true,
                reasoning_effort: settings.thinking, reasoning_budget_tokens: thinkingBudget(settings)};
  if (!(settings.temperature > 0)) {
    body.temperature = 0;
  } else if (!samplingUntouched(settings)) {
    Object.assign(body, {temperature: +settings.temperature, top_p: +settings.top_p, top_k: +settings.top_k});
  }
  if (settings.seed) body.seed = +settings.seed;
  if (projectionLoaded()) body.experimental_speed_projection = !!settings.esp;
  // Capability negotiation is separate from the independent Image Studio:
  // Native may support image jobs without supporting an in-chat image tool.
  window.MikuchinChatCapabilities.apply(body, health, settings,
    {stateless, mcpTools:mcpInfo.tools});
  if (sessionV1 && sessionId) body.strata_session_id = sessionId;
  if (stateless) body.mikuchin_stateless = true;

  let firstAt = null, thinkStart = null, usage = null, frame = 0;
  const paint = () => {
    frame = 0;
    // Do not flash half of a model's legacy tool-call JSON to the user.
    if (m.text.trimStart().startsWith("{") || m.text.trimStart().startsWith("```json")) return;
    updateAssistant(el, m, true); scrollDown();
  };
  try {
    const r = await fetch("v1/chat/completions", {method: "POST", headers: headers(true),
                                                   body: JSON.stringify(body), signal});
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { msg = (await r.json()).error.message || msg; } catch (e) { /* not json */ }
      if (r.status === 401) msg = "This server needs an API key: add it under Settings.";
      throw new Error(msg);
    }
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      buf += dec.decode(value, {stream: true});
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;              // ": keep-alive" comments while a long prompt is read
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        let j;
        try { j = JSON.parse(data); } catch (e) { continue; }
        if (j.error) throw new Error(j.error.message || "the engine reported an error");
        if (j.usage) usage = j.usage;
        if (j.strata_mcp) onTool(m, j.strata_mcp);
        const d = (j.choices && j.choices[0] && j.choices[0].delta) || {};
        const lastTool = m.tools && m.tools.length ? m.tools[m.tools.length - 1] : null;   // a new round after a tool
        if (d.reasoning_content) {
          if (!firstAt) firstAt = performance.now();
          if (!thinkStart) thinkStart = performance.now();
          if (lastTool && m.reasoning && lastTool.rat === m.reasoning.length) m.reasoning += "\n\n";
          m.reasoning += d.reasoning_content;
        }
        if (d.content) {
          if (!firstAt) firstAt = performance.now();
          if (thinkStart && m.thinkSecs == null) m.thinkSecs = (performance.now() - thinkStart) / 1000;
          if (lastTool && m.text && lastTool.at === m.text.length) m.text += "\n\n";
          m.text += d.content;
        }
        if (!frame) frame = requestAnimationFrame(paint);
      }
    }
  } catch (e) {
    if (e.name === "AbortError") {
      m.stopped = true;
    } else {
      if (thinkStart && m.thinkSecs == null) m.thinkSecs = (performance.now() - thinkStart) / 1000;
      if (frame) cancelAnimationFrame(frame);
      throw e;
    }
  }
  if (thinkStart && m.thinkSecs == null) m.thinkSecs = (performance.now() - thinkStart) / 1000;
  if (frame) cancelAnimationFrame(frame);
  const n = usage ? usage.completion_tokens : null;
  if (n && firstAt) {
    const secs = (performance.now() - firstAt) / 1000;
    m.meta = `${fmt(n)} tokens${secs > 0.25 ? ` · ${fmt(n / secs, 1)} tok/s` : ""}${m.stopped ? " · stopped" : ""}` +
             (projectionLoaded() ? (settings.esp ? " · projection on" : " · projection off") : "");
  } else if (m.stopped) {
    m.meta = "Stopped";
  }
  for (const t of m.tools || []) if (t.state === "writing" || t.state === "running") { t.state = "skipped"; t.ms = null; }
  const ran = (m.tools || []).filter((t) => t.state === "done" || t.state === "error").length;
  if (ran) m.meta = `${m.meta ? `${m.meta} · ` : ""}${ran} tool call${ran > 1 ? "s" : ""}`;
  if (m.limit) m.meta = `${m.meta || ""} · stopped at the limit of ${m.limit} tool rounds (mcp.max_rounds)`;
  // A failed/aborted first answer remains uninitialized, so retry can run it.
  if (workflowInitPending && !m.stopped && m.text?.trim() && workflowSessionId)
    await window.polyWorkflowCommit?.(workflowSessionId);
  updateAssistant(el, m, false);
}

// Regenerates the answer at messages[i]: keeps the previous one as a variant, discards any variants after
// the current one, streams a new answer into the same message. On failure the previous answer is restored.
async function regenerateMessage(i) {
  if (busy || window.MikuchinChatApi?.changing()) { toast("warn", "Still writing", "Stop the answer first."); return; }
  if(chatProfile!=="local" && (!window.MikuchinChatApi?.selected() || window.MikuchinChatApi.selected().revision!==chatRevision)){toast("warn","聊天 API 服务不可用","请重新选择并确认聊天模型");return;}
  const m = messages[i];
  if (!m || m.role !== "assistant") return;
  const el = $("chat").querySelector(`.st-msg[data-i="${i}"]`);
  if (!el) return;
  swipeInit(m);
  swipeSave(m);
  m.swipes.length = m.swipeIndex + 1;          // a new variant discards the ones after the current one
  const keep = swipeSnapshot(m);
  m.text = ""; m.reasoning = ""; m.tools = null; m.meta = null;
  m.thinkSecs = null; m.stopped = false; m.error = null; m.limit = null;
  const controller = new AbortController();
  busy = {controller, msg: m, cutoff: i};
  const responseSession=sessionId;
  if (i < messages.length - 1) {
    toast("info", "Regenerating an earlier message",
          `${messages.length - i - 1} later message(s) stay in the chat, and the next request will still see them.`,
          7000);
  }
  setBusy(true);
  updateAssistant(el, m, true);
  try {
    if (health.chat_tool_calling || chatProfile !== "local") {
      if (window.MikuchinNativeToolClient?.unfinished(m))
        throw Error("当前工具调用尚未结束，请先完成该任务");
      delete m.native_turn_id;
      delete m.native_tool_state;
      await submitModelToolTurn(m, el, controller.signal);
    } else {
      await streamInto(m, el, controller.signal);
    }
    m.swipes.push(swipeSnapshot(m));
    m.swipeIndex = m.swipes.length - 1;
  } catch (e) {
    m.error = e.message || String(e);
    toast("error", "Regeneration failed", m.error, 6000);
    Object.assign(m, keep);
    m.swipes[m.swipeIndex] = keep;
  }
  if(sessionId===responseSession){
    if(busy?.msg===m)busy=null;
    setBusy(false);
    updateAssistant(el, m, false);
    saveChat();
    scrollDown();
  }
}

// Moves between variants: saves the current answer, loads the neighbour.
function swipeGo(i, delta) {
  if (busy) return;
  const m = messages[i];
  if (!m || m.role !== "assistant") return;
  swipeInit(m);
  const n = m.swipes.length;
  if (n < 2) return;
  swipeSave(m);
  m.swipeIndex = (m.swipeIndex + delta + n) % n;
  swipeLoad(m);
  const el = $("chat").querySelector(`.st-msg[data-i="${i}"]`);
  if (el) updateAssistant(el, m, false);
  saveChat();
}

function msgEl(m, i) {
  const el = document.createElement("div");
  el.className = `st-msg st-msg--${m.role}`;
  el.dataset.i = i;
  if (m.role === "user") {
    if (m.files && m.files.length) {
      const wrap = document.createElement("div");
      wrap.className = "msg-images";
      for (const f of m.files) {
        const c = document.createElement("span");
        c.className = "chip";
        c.innerHTML = icon("attach", "st-icon st-icon--sm");
        c.append(f.name);
        wrap.appendChild(c);
      }
      el.appendChild(wrap);
    }
    if (m.images && m.images.length) {
      const wrap = document.createElement("div");
      wrap.className = "msg-images";
      for (const im of m.images) {
        if (im.url) { const img = document.createElement("img"); img.src = im.url; img.alt = im.name || "image"; wrap.appendChild(img); }
        else { const c = document.createElement("span"); c.className = "chip"; c.innerHTML = icon("image", "st-icon st-icon--sm"); c.append(im.name || "image"); wrap.appendChild(c); }
      }
      el.appendChild(wrap);
    }
    const b = document.createElement("div");
    b.className = "st-bubble";
    b.textContent = m.text;
    el.appendChild(b);
    const meta = document.createElement("div");
    meta.className = "st-msg__meta";
    meta.textContent = `You · ${timeStr(m.time)}`;
    el.appendChild(meta);
  } else {
    el.innerHTML = `<details class="st-collapse think" hidden><summary>${icon("thinking", "st-icon st-icon--sm")}<span class="think-title"></span>` +
      `${icon("chevron", "st-icon st-icon--sm st-chev")}</summary><div class="st-collapse__body thinking"></div></details>` +
      `<div class="st-bubble"></div><div class="st-msg__meta"><span class="meta-text"></span>` +
      `<button class="st-btn st-btn--icon" data-msg-regen aria-label="Regenerate" title="Regenerate">↻</button>` +
      `<button class="st-btn st-btn--icon" data-msg-prev aria-label="Previous variant" title="Previous variant">‹</button>` +
      `<span class="swipe-count" data-swipe-count></span>` +
      `<button class="st-btn st-btn--icon" data-msg-next aria-label="Next variant" title="Next variant">›</button>` +
      `<button class="st-btn st-btn--icon" data-msg-copy aria-label="Copy the answer" title="Copy">${icon("copy")}</button></div>`;
    updateAssistant(el, m, false);
  }
  return el;
}
// One MCP tool call in the answer: a compact block (name, state, a one-line preview) that opens to the arguments and
// the result as the model read it.  Its body is built only while open: a result can be 20,000 characters.
const TOOL_STATE = {writing: ["st-badge--reading", "Writing"], running: ["st-badge--generating", "Running"], done: ["", "Done"],
                    error: ["st-badge--error", "Error"], skipped: ["st-badge--queued", "Not run"]};
function toolHtml(t, k) {
  const [cls, defaultLabel] = TOOL_STATE[t.state] || ["", t.state];
  const label=t.native_turn_id && t.status_label ? t.status_label : defaultLabel;
  const toolTimer=Number.isFinite(t.image_job_started_at) && t.image_job_started_at>0 ?
    `<span class="muted small" data-native-tool-clock-start="${t.image_job_started_at}"
    ${Number.isFinite(t.image_job_finished_at) ? `data-native-tool-clock-end="${t.image_job_finished_at}"` : ""}
    aria-label="图像生成耗时"></span>` : "";
  const args = t.arguments == null ? "" : JSON.stringify(t.arguments, null, 2);
  const nativeFailed = Boolean(t.native_turn_id && t.state === "error");
  const resultText = nativeFailed ? window.MikuchinNativeToolClient.errorText(t.error_detail || t.result) : t.result;
  const preview = nativeFailed ? (window.MikuchinNativeToolClient.errorLabel(resultText,t.error_category) + " · 查看错误详情") : (t.result != null ? t.result : args.replace(/\s+/g, " "));
  let body = "";
  if (t.open) {
    body = `<div class="tool-call__label">Arguments</div><pre class="tool-call__pre">${esc(args || "(being written)")}</pre>`;
    if (!nativeFailed && Array.isArray(t.phase_history) && t.phase_history.length) {
      body += `<div class="tool-call__label">执行阶段（已观察到的状态）</div>`+
        `<div class="muted small">${t.phase_history.map(esc).join(" · ")}</div>`;
    }
    if (t.result != null) {
      body += `<div class="tool-call__label">${t.state === "running" || t.state === "writing" ? "Status" : (t.ok ? "Result" : "Error")}${t.chars ? ` · ${fmt(t.chars)} characters` : ""}` +
              `${t.truncated ? ", cut for the model" : ""}</div><pre class="tool-call__pre">${esc(resultText)}</pre>`;
    }
  }
  if (t.image_request_id && (t.state === "running" ||
       (t.native_turn_id && t.state === "writing")) && t.open)
    body += `<button type="button" class="st-btn st-btn--secondary"
      data-chat-image-cancel="${esc(t.image_request_id)}">${t.native_turn_id ?
        "取消尚未执行的工具请求" : "仅取消尚未执行的排队任务"}</button>`;
  return `<details class="st-collapse tool-call" data-tool="${k}" data-state="${esc(t.state)}"${t.open ? " open" : ""}>` +
    `<summary>${icon("tool", "st-icon st-icon--sm")}<span class="tool-call__name" title="${esc(t.name || "")}">${esc(t.tool || t.name || "tool")}</span>` +
    (t.server ? `<span class="muted small">${esc(t.server)}</span>` : "") +
    `<span class="tool-call__preview muted">${esc(preview.slice(0, 200))}</span>` +
    `<span class="st-badge ${cls}">${esc(label)}</span>${toolTimer}${t.ms != null && t.state !== "skipped" ? `<span class="muted small">${fmt(t.ms / 1000, 1)} s</span>` : ""}` +
    `${icon("chevron", "st-icon st-icon--sm st-chev")}</summary><div class="st-collapse__body">${body}</div></details>`;
}
function renderNativeToolClocks(now=Date.now()){
  for(const label of document.querySelectorAll("[data-native-tool-clock-start]")){
    const start=Number(label.dataset.nativeToolClockStart);
    if(!Number.isFinite(start) || start<=0)continue;
    const end=Number(label.dataset.nativeToolClockEnd);
    const stopped=Number.isFinite(end)&&end>0;
    const elapsed=Math.max(0,Math.floor((stopped?end*1000:now)-start*1000)/1000);
    const seconds=Math.floor(elapsed);
    const hours=Math.floor(seconds/3600);
    const mm=String(Math.floor(seconds/60)%60).padStart(2,"0");
    const ss=String(seconds%60).padStart(2,"0");
    label.textContent=(stopped?"耗时 ":"已运行 ")+
      (hours ? String(hours).padStart(2,"0")+":" : "")+mm+":"+ss;
  }
}
setInterval(renderNativeToolClocks,1000);
// the answer's text with the tool blocks where the model called them
function answerHtml(m) {
  if (!m.tools || !m.tools.length) return markdown(m.text || "");
  let html = "", pos = 0;
  m.tools.forEach((t, k) => {
    const at = Math.min(Math.max(t.at || 0, pos), m.text.length);
    if (at > pos) html += markdown(m.text.slice(pos, at));
    pos = at;
    if (!t.native_hide_header) html += toolHtml(t, k);
    if (!t.native_hide_image && t.image_file && /^[a-f0-9]{32}\.png$/.test(t.image_file)) {
      const path = "v1/images/files/" + t.image_file;
      const original = t.image_original_file && /^[a-f0-9]{32}\.png$/.test(t.image_original_file)
        ? "v1/images/files/" + t.image_original_file : "";
      // Never expose the private image as a URL for an unauthenticated <img>.
      // Clicking is a read-only viewer; saving is only via its top-right button.
      html += `<figure class="st-generated-image"><a href="#" data-native-image-preview="${path}">` +
              `<img data-native-image-src="${path}" alt="${esc(t.image_prompt || "Generated image")}" loading="lazy"></a>` +
              `<figcaption>${t.upscale_applied ? "Anime 4× · " : ""}${((window.MIKUCHIN_TRANSLATIONS || {})[$("ui-language")?.value] || {})[t.edited_previous ? "Edited image" : "Generated image"] || (t.edited_previous ? "Edited image" : "Generated image")}` +
              (original ? ` · <a href="#" data-native-image-preview="${original}">Original</a>` : "") +
              (t.upscale_fallback ? " · Upscale failed; showing original" : "") + `</figcaption></figure>`;
    }
  });
  return html + markdown(m.text.slice(pos));
}
// a tool event from the stream (the `strata_mcp` field of a chunk)
function onTool(m, x) {
  if (x.event === "limit") { m.limit = x.max_rounds; return; }
  m.tools = m.tools || [];
  let t = m.tools.find((y) => y.id === x.id);
  if (!t) { t = {id: x.id, name: x.name, at: m.text.length, rat: m.reasoning.length, state: "writing"}; m.tools.push(t); }
  if (x.event === "call") {
    Object.assign(t, {name: x.name, server: x.server, tool: x.tool, arguments: x.arguments, round: x.round, state: "running"});
  } else if (x.event === "result") {
    Object.assign(t, {result: x.text, ok: x.ok, chars: x.chars, truncated: x.truncated, ms: x.ms,
                      state: x.skipped ? "skipped" : x.ok ? "done" : "error"});
    if (x.image_job_id) {
      t.image_job_id = x.image_job_id;
      t.state = "running"; // HTTP request is done; desktop processing is not.
    }
    if (x.image_file) {
      t.image_file = x.image_file; t.image_prompt = x.image_prompt || "";
      t.image_original_file = x.image_original_file || "";
      t.edited_previous = x.edited_previous === true;
      t.upscale_applied = x.upscale_applied === true;
      t.upscale_fallback = x.upscale_fallback === true;
    }
  }
}
// Chat image jobs are executed by desktop workers. Browser polling is only
// presentation; closing the tab cannot cancel or erase a finished image.
let chatImageVisionPending = false;
let chatImageJobPolling = false;
async function refreshChatImageJobs() {
  if (!sessionV1 || !sessionId || chatImageJobPolling || document.hidden) return;
  const pending = messages.some(m => m.role === "assistant" &&
    (m.tools || []).some(t => !t.native_turn_id &&
      (t.image_job_id || t.image_request_id) && t.state === "running"));
  if (!pending) return;
  const currentId = sessionId;
  chatImageJobPolling = true;
  try {
    const r = await fetch("v1/mikuchin/image-jobs?session_id=" + encodeURIComponent(currentId),
      {headers:headers(),cache:"no-store"});
    if (!r.ok || sessionId !== currentId) return;
    const result = await r.json();
    if (sessionId !== currentId) return;
    const jobs = new Map((result.jobs || []).map(job => [job.id,job]));
    const requests = new Map((result.jobs || []).filter(job => job.request_id).map(job => [job.request_id,job]));
    let changed = false;
    for (const m of messages) {
      if (m.role !== "assistant") continue;
      for (const t of m.tools || []) {
        if (t.native_turn_id) continue; // owned by the model-turn state machine
        const job = jobs.get(t.image_job_id) || requests.get(t.image_request_id);
        if (!job && t.image_request_id && !t.image_job_id &&
            Date.now()-(t.created_at || m.time || Date.now()) > 30_000 &&
            t.state === "running") {
          // No matching task after repeated readbacks. Never auto-submit a
          // second paid request to 'fix' a network timeout.
          t.state="error";t.ok=false;
          t.result="后台未找到此次提交记录；如提供商可能计费，请先检查任务中心再决定是否重试。";
          m.text="提交状态未得到确认，未自动重复提交。";
          changed=true;
          continue;
        }
        if (!job || t.state !== "running") continue;
        if (!t.image_job_id) t.image_job_id=job.id;
        if (job.state === "running") {
          const progress=job.phase || "等待图像任务";
          if (t.result !== progress) {t.result=progress;changed=true;}
          continue;
        }
        if (!["done","error","interrupted","success","failed"].includes(job.state)) continue;
        if (job.state === "done" || job.state === "success") {
          const picture = job.result || {};
          Object.assign(t, {state:"done",ok:true,result:picture.text || "图片已生成。",
            image_file:picture.image_file || "",
            image_original_file:picture.image_original_file ||
              (picture.upscale_original_id ? picture.upscale_original_id + ".png" : ""),
            image_prompt:picture.image_prompt || job.request?.prompt || "",
            image_model:picture.image_model || picture.model || "",
            edited_previous:picture.edited_previous===true,
            upscale_applied:picture.upscale_applied===true,upscale_fallback:picture.upscale_fallback===true});
          if (picture.reply_text && (!m.text || m.text.includes("已提交桌面端后台生图任务")))
            m.text = picture.reply_text;
          else if (health.chat_image_jobs) {
            m.text="图片已生成。";
            // Mark before the request to prevent re-running local vision on
            // refresh or after a lost connection. Never retry paid generation.
            if (health.images && !t.vision_state) {
              t.vision_state="requested";
              queueMicrotask(() => void describeNativeChatImage(m,t,currentId));
            }
          }
        } else {
          Object.assign(t,{state:"error",ok:false,result:job.error || "桌面端生图任务未完成"});
          if (health.chat_image_jobs) m.text="图像任务未完成；如需重新生成，请显式再次提交。";
        }
        if (Array.isArray(m.swipes)) swipeSave(m);
        changed = true;
      }
    }
    if (changed) {
      if (!busy) renderChat();
      saveChat();
    }
  } catch (error) { console.warn("Image job refresh:", error); }
  finally { chatImageJobPolling = false; }
}
setInterval(() => { void refreshChatImageJobs(); void refreshNativeToolTurns(); }, 2500);

function updateAssistant(el, m, streaming) {
  const det = el.querySelector("details.think");
  if (m.reasoning) {
    det.hidden = false;
    const thinkingNow = streaming && !m.text;
    el.querySelector(".think-title").textContent = thinkingNow ? "Thinking…" :
      m.thinkSecs != null ? `Thought for ${fmt(m.thinkSecs, 1)} s` : "Thoughts";
    const body = el.querySelector(".thinking");
    if (det.open || thinkingNow) body.textContent = m.reasoning;
    else body.dataset.pending = "1";
    // open while it streams (if wanted), closed once the answer starts - unless the user toggled it themselves
    if (thinkingNow && settings.show && !det.dataset.touched && !det.open) { det._auto = true; det.open = true; }
    if (!thinkingNow && det.open && !det.dataset.touched) { det._auto = true; det.open = false; }
  }
  const bubble = el.querySelector(".st-bubble");
  if (window.MikuchinSecureImages)
    window.MikuchinSecureImages.clearWithin(bubble);
  if (m.error) {
    bubble.innerHTML = `<div class="msg-error"></div>`;
    bubble.firstChild.textContent = m.error;
  } else if (!m.text && streaming && !(m.tools && m.tools.length)) {
    bubble.innerHTML = m.reasoning ? `<span class="muted cursor">Writing</span>` : `<span class="cursor"></span>`;
  } else {
    bubble.innerHTML = answerHtml(m);
    if (streaming) bubble.classList.add("cursor"); else bubble.classList.remove("cursor");
    if (window.MikuchinSecureImages)
      for (const im of bubble.querySelectorAll("img[data-native-image-src]"))
        void window.MikuchinSecureImages.load(im,im.dataset.nativeImageSrc).catch(console.warn);
  }
  el.querySelector(".meta-text").textContent = m.meta || (streaming ? "" : m.stopped ? "Stopped" : "");
  el.querySelector("[data-msg-copy]").hidden = streaming || !m.text;
  // swipe controls: regenerate disabled while streaming; prev/next shown when there is more than one variant
  const rg = el.querySelector("[data-msg-regen]");
  const pv = el.querySelector("[data-msg-prev]");
  const nx = el.querySelector("[data-msg-next]");
  const cnt = el.querySelector("[data-swipe-count]");
  const n = Array.isArray(m.swipes) ? m.swipes.length : 1;
  const idx = m.swipeIndex || 0;
  if (rg) rg.disabled = streaming;
  if (pv) pv.hidden = streaming || n < 2;
  if (nx) nx.hidden = streaming || n < 2;
  if (cnt) { cnt.hidden = streaming || n < 2; cnt.textContent = n > 1 ? `${idx + 1}/${n}` : ""; }
}
function renderChat() {
  const chat = $("chat");
  chat.querySelectorAll(".st-msg").forEach((e) => e.remove());
  $("chat-empty").hidden = messages.length > 0;
  messages.forEach((m, i) => chat.appendChild(msgEl(m, i)));
  window.polyCharacterRefresh?.();
  scrollDown(true);
}
function nearBottom() { const s = $("chat-scroll"); return s.scrollHeight - s.scrollTop - s.clientHeight < 120; }
function scrollDown(force) { const s = $("chat-scroll"); if (force || nearBottom()) s.scrollTop = s.scrollHeight; }

$("chat").addEventListener("click", (e) => {
  const preview=e.target.closest("[data-native-image-preview]");
  if(preview){
    e.preventDefault();
    const path=preview.dataset.nativeImagePreview;
    const alt=preview.querySelector("img")?.alt || "聊天生成图片";
    if(!window.MikuchinChatImageViewer)return;
    void window.MikuchinChatImageViewer.open(path,alt)
      .catch(error=>toast("error","无法预览图片",String(error)));
    return;
  }
  const download=e.target.closest("[data-native-image-download]");
  if (download) {
    e.preventDefault();
    const path=download.dataset.nativeImageDownload;
    if (!window.MikuchinSecureImages) return;
    void window.MikuchinSecureImages.prefetch(path).then(blob => {
      const url=URL.createObjectURL(blob);
      const a=document.createElement("a");a.href=url;a.download=path.split("/").at(-1);
      a.click();setTimeout(() => URL.revokeObjectURL(url),3000);
    }).catch(error => toast("error","图片下载失败",String(error)));
    return;
  }
  const cancel=e.target.closest("[data-chat-image-cancel]");
  if (cancel) {
    const m=messages[+cancel.closest(".st-msg").dataset.i];
    const t=(m?.tools || []).find(x => x.image_request_id === cancel.dataset.chatImageCancel);
    if (t) void cancelNativeChatImage(t);
    return;
  }
  const rg = e.target.closest("[data-msg-regen]");
  if (rg) { regenerateMessage(+rg.closest(".st-msg").dataset.i); return; }
  const pv = e.target.closest("[data-msg-prev]");
  if (pv) { swipeGo(+pv.closest(".st-msg").dataset.i, -1); return; }
  const nx = e.target.closest("[data-msg-next]");
  if (nx) { swipeGo(+nx.closest(".st-msg").dataset.i, +1); return; }
  const cc = e.target.closest("[data-code-copy]");
  if (cc) { copyText(cc.closest(".st-code").querySelector("pre").textContent, cc); return; }
  const mc = e.target.closest("[data-msg-copy]");
  if (mc) { const i = +mc.closest(".st-msg").dataset.i; copyText(messages[i].text, mc); return; }
  // a tool block: its open state lives in the message (the answer is rebuilt while it streams), so the click sets it
  const sum = e.target.closest(".tool-call > summary");
  if (sum) {
    e.preventDefault();
    const el = sum.closest(".st-msg"), m = messages[+el.dataset.i], t = m && m.tools && m.tools[+sum.parentElement.dataset.tool];
    if (!t) return;
    t.open = !t.open;
    updateAssistant(el, m, !!busy && busy.msg === m);
  }
});
$("chat").addEventListener("toggle", (e) => {
  const d = e.target;
  if (d.tagName !== "DETAILS" || !d.classList.contains("think")) return;
  if (d._auto) { d._auto = false; return; }          // our own open/close, not the user's
  d.dataset.touched = "1";
  const body = d.querySelector(".thinking");
  if (d.open && body.dataset.pending) { body.textContent = messages[+d.closest(".st-msg").dataset.i].reasoning; delete body.dataset.pending; }
}, true);

function apiMessages() {
  const out = [];
  const end = busy && busy.cutoff != null ? busy.cutoff + 1 : messages.length;
  // The parent contains the latest native job state. A background completion
  // is a second UI message for that same job, not a second model tool call.
  const nativeParents=new Set();
  for (let k=0;k<end;k++) {
    const m=messages[k];
    if (m.role==="assistant" && !m.native_completion_of && !(busy && busy.msg===m)) {
      const t=nativeImageHistoryTool(m);
      if (t) nativeParents.add(t.native_turn_id);
    }
  }
  for (let k = 0; k < end; k++) {
    const m = messages[k];
    if (m.role === "user") {
      const imgs = (m.images || []).filter((i) => i.url);
      const text = userText(m);
      out.push({role: "user", content: imgs.length ? [{type: "text", text},
        ...imgs.map((i) => ({type: "image_url", image_url: {url: i.url}}))] : text});
    } else if (!(busy && busy.msg === m)) {            // the answer being asked for now is not history yet
      if (m.native_completion_of && nativeParents.has(m.native_completion_of)) continue;
      out.push(...assistantMessages(m));
    }
  }
  return out;
}
// An answer that used MCP tools goes back as the model wrote it: per round the text before the calls, the calls and
// their results (as the model read them), then the rest - so the next question can build on what the tools found.
// Native task prose belongs to the UI, never to the visual semantic history.
function nativeImageHistoryTool(m) {
  return (m.tools || []).find(t=>t.native_turn_id &&
    ["generate_image","edit_image"].includes(t.name));
}
function nativeImageHistoryResult(t,m={}) {
  if (!t.native_turn_id || !["generate_image","edit_image"].includes(t.name)) return t.result;
  const args=t.arguments || {};
  const state=m.native_tool_state;
  const hasImage=/^[a-f0-9]{32}\.png$/.test(t.image_file || "");
  const success=hasImage && (t.state==="done" || ["image_done","vision_running","vision_done","vision_failed"].includes(state));
  let status="unknown";
  if (success) status="succeeded";
  else if (state==="awaiting_approval") status="awaiting_approval";
  else if (state==="cancelled") status="cancelled";
  else if (["image_failed","failure_running","tool_rejected","unavailable","decision_error"].includes(state) || t.state==="error") status="failed";
  else if (["queued","running","image_done","vision_running"].includes(state) || t.state==="running") status="pending";
  const errorCategory=typeof t.error_category==="string" && /^[a-z_]{1,80}$/.test(t.error_category) ? t.error_category : null;
  return JSON.stringify({
    kind:"historical_image_task",tool:t.name,status,
    image_available_in_history:success,
    ...(t.name==="generate_image" ? {prompt:String(args.prompt || t.image_prompt || "")} :
      {instruction:String(args.instruction || t.image_prompt || "")}),
    ...(typeof args.use_character_reference==="boolean" ? {use_character_reference:args.use_character_reference} : {}),
    edited_previous:t.name==="edit_image",
    ...(state==="vision_failed" ? {visual_feedback_status:"failed"} :
      ["image_done","vision_running"].includes(state) ? {visual_feedback_status:"pending"} : {}),
    ...(status==="failed" && errorCategory ? {error_category:errorCategory} : {})
  });
}
function assistantMessages(m) {
  const native=nativeImageHistoryTool(m);
  if (native) {
    const result=nativeImageHistoryResult(native,m);
    // Only a confirmed image with a valid historical call gets a tool exchange.
    // Pending, failed, or cancelled tasks remain explicit non-executable records.
    if (JSON.parse(result).status==="succeeded" && typeof native.id==="string" && native.id) {
      return [{role:"assistant",content:"",
        tool_calls:[{id:native.id,type:"function",function:{name:native.name,arguments:JSON.stringify(native.arguments || {})}}]},
        {role:"tool",tool_call_id:native.id,content:result}];
    }
    return [{role:"assistant",content:"[Historical image task status] "+result}];
  }
  // Old failed background completions may lack a copied tool; do not send
  // their acknowledgement/error prose as ordinary conversation.
  if (m.native_completion_of) return [{role:"assistant",content:'[Historical image task status] {"kind":"historical_image_task","status":"completion_without_record"}'}];
  const ran = (m.tools || []).filter((t) => t.round != null && t.result != null && t.state !== "skipped");
  // #1392: a turn with no answer text (only reasoning, a stop before the first content token, or an error) still goes
  // back as an assistant turn, so the history keeps alternating and a reasoning model sees that it already answered.
  // The server leaves such a turn out of the prompt itself (serve/frontend.py, #843); reasoning_content rides along.
  if (!ran.length) {
    const msg = {role: "assistant", content: m.text || ""};
    if (!m.text && m.reasoning) msg.reasoning_content = m.reasoning;
    return [msg];
  }
  const out = [];
  let pos = 0;
  for (const r of [...new Set(ran.map((t) => t.round))]) {
    const calls = ran.filter((t) => t.round === r);
    const at = Math.min(Math.max(pos, calls[0].at || 0), m.text.length);
    out.push({role: "assistant", content: m.text.slice(pos, at).trim(),
              tool_calls: calls.map((t) => ({id: t.id, type: "function", function: {name: t.name, arguments: JSON.stringify(t.arguments || {})}}))});
    for (const t of calls) out.push({role: "tool", tool_call_id: t.id, content: t.result});
    pos = at;
  }
  const rest = m.text.slice(pos).trim();
  if (rest) out.push({role: "assistant", content: rest});
  return out;
}

function chatVisionAvailable(){return chatProfile==="local" ? !!health.images : !!window.MikuchinChatApi?.selected()?.vision;}
function updateChatModelNotice(){
  const p=window.MikuchinChatApi?.selected();
  const sub=$("chat-empty-sub");
  if(sub && chatProfile==="local"){sub.dataset.model=health.model||"";sub.textContent=`${health.model||"PolyStrata"} ${ui("The model runs on this PC. Nothing leaves it.")}`;}
  else if(sub && p){sub.removeAttribute("data-model");sub.textContent=`${p.name} · ${p.model} · ${ui("聊天上下文将发送给服务商")}`;}
  $("attach-btn").title=ui(chatVisionAvailable()?"Attach a text file or a picture (or drop it here)":"Attach a text file (or drop it here)");
}
function setBusy(on) {
  $("stop-btn").hidden = !on;
  $("send-btn").disabled = on || sessionTransition;
  $("composer-hint").textContent = on ? "" : "Shift+Enter: send";
  window.MikuchinChatApi?.render();
}

// Do not enqueue an image into a stale session while New Chat is still
// waiting for its previous save / default role assignment to finish.
let sessionTransition = false;
async function send() {
  const text = $("input").value.trim();
  if ((!text && !attachments.length) || busy || sessionTransition) return;
  if (window.MikuchinChatApi?.changing()) return;
  if (chatProfile!=="local" && (!window.MikuchinChatApi?.ready() || !window.MikuchinChatApi.selected() || window.MikuchinChatApi.selected().revision!==chatRevision)) { toast("warn","聊天 API 服务不可用","请选择已配置的模型");return; }
  if (chatImageVisionPending || messages.some(x => x.role === "assistant" &&
        !x.native_background &&
        ((x.tools || []).some(t => t.image_request_id && t.state === "running") ||
         window.MikuchinNativeToolClient?.unfinished(x)))) {
    toast("info","Image generation in progress","Wait for this conversation's image task to finish before sending the next turn.");
    return;
  }
  messages.push({role: "user", text, images: attachments.filter((a) => a.kind !== "file"),
                 files: attachments.filter((a) => a.kind === "file"), time: Date.now()});
  attachments = [];
  renderAttachments();
  $("input").value = "";
  autosize();
  const m = {role: "assistant", text: "", reasoning: "", time: Date.now()};
  messages.push(m);
  saveChat();                              // persist the user's question even if generation is interrupted
  renderChat();
  const el = $("chat").lastElementChild;
  const controller = new AbortController();
  busy = {controller, msg: m};
  const responseSession=sessionId;
  setBusy(true);
  try {
    if (health.chat_tool_calling || chatProfile !== "local") {
      await submitModelToolTurn(m,el,controller.signal);
    } else {
      // No keyword route. The model must explicitly emit validated
      // tool_calls through the Native Gateway before an image may be created.
      await streamInto(m,el,controller.signal);
    }
  } catch (e) {
    m.error = e.message || String(e);
    toast("error", "The request failed", m.error, 6000);
    updateAssistant(el, m, false);
  }
  if(sessionId===responseSession){
    if(busy?.msg===m)busy=null;
    setBusy(false);
    updateAssistant(el, m, false);
    saveChat();
    if (sessionV1) sessionSaveChain.then(refreshSessionPicker).catch(console.warn);
    deliverNativeBackgroundCompletions();
    scrollDown();
  }
}

// The Native model (not a keyword matcher) chooses whether to invoke
// generate_image/edit_image. A persisted turn_id is the sole billing-safe
// idempotency key. NEVER automatically POST this turn a second time.
const nativeTurnPath = id => "v1/mikuchin/chat/turns/" + encodeURIComponent(id);
async function nativeTurnResponse(response) {
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(value.error?.message || "模型工具服务 HTTP " + response.status);
  return value;
}
async function receiveNativeToolStream(request,m,el,fixedSession) {
  if(!window.MikuchinToolStream?.Decoder)
    throw Error("Native stream decoder missing");
  const response=await fetch("v1/mikuchin/chat/turns/stream",{
    method:"POST",headers:{...headers(true),Accept:"text/event-stream"},
    body:JSON.stringify(request)
    // Deliberately no AbortSignal: the server may already have accepted a
    // model decision; disconnects are recovered with GET, never POST retry.
  });
  if(!response.ok){
    const data=await response.json().catch(()=>({}));
    const err=Error(data.error?.message||("Tool stream HTTP "+response.status));
    // Validation/auth/maintenance rejection is a confirmed non-submission.
    err.notSubmitted=[400,401,403,404,409,413,503].includes(response.status);
    throw err;
  }
  if(!response.body)throw Error("Tool stream has no readable body");
  let decision=null,thinkStart=null,lastPaint=0,lastSave=0;
  const paint=()=>{
    if(sessionId!==fixedSession || !el.isConnected)return;
    // Tool-looking legacy JSON is not a user-facing partial answer.
    if(m.text.trimStart().startsWith('{"action"'))return;
    updateAssistant(el,m,true);
    scrollDown();
  };
  const parser=new window.MikuchinToolStream.Decoder(event=>{
    if(event.type==="done"){
      decision=event.turn;
      return;
    }
    if(event.type==="error")throw Error(event.message || "Native model stream error");
    if(event.type!=="delta" || sessionId!==fixedSession)return;
    const now=performance.now();
    if(typeof event.reasoning==="string" && event.reasoning){
      if(!thinkStart)thinkStart=now;
      m.reasoning+=event.reasoning;
    }
    if(typeof event.text==="string" && event.text){
      if(thinkStart && m.thinkSecs==null)m.thinkSecs=(now-thinkStart)/1000;
      m.text+=event.text;
    }
    if(now-lastPaint>65){lastPaint=now;paint();}
    if(now-lastSave>1000){lastSave=now;saveChat();}
  });
  const reader=response.body.getReader(),decoder=new TextDecoder();
  try {
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      parser.push(decoder.decode(value,{stream:true}));
    }
    parser.push(decoder.decode());
    parser.finish();
  } finally {
    m.native_stream_active=false;
    if(thinkStart && m.thinkSecs==null)
      m.thinkSecs=(performance.now()-thinkStart)/1000;
    if(sessionId===fixedSession)paint();
  }
  return decision;
}
function applyNativeTurn(m,turn) {
  window.MikuchinNativeToolClient.apply(m,turn);
  if (Array.isArray(m.swipes)) swipeSave(m);
  saveChat();
  if (!busy || busy.msg === m) renderChat();
}
function deliverNativeBackgroundCompletions() {
  // Persist a separate result/vision message, never replacing a reply that
  // the user received while an online/concurrent image task was working.
  if(busy || !sessionId)return;
  let changed=false;
  for(const parent of [...messages]){
    if(!parent.native_background || !parent.native_completion_ready)continue;
    const ident=parent.native_turn_id;
    if(!ident)continue;
    if(!messages.some(m=>m.native_completion_of===ident)){
      const tool=(parent.tools || []).find(t=>t.native_turn_id===ident);
      const failed=parent.native_completion_type==="failed";
      if(!failed && !tool?.image_file)continue;
      const visibleTool=failed?null:{...tool,round:1,at:0,
        native_hide_image:false,native_hide_header:true};
      messages.push({role:"assistant",text:parent.native_completion_text ||
        (failed?"这次生图失败了，请查看任务卡片中的错误。":"画好了，你看看这张图片！"),
        reasoning:"",time:Date.now(),tools:visibleTool?[visibleTool]:null,
        native_completion_of:ident,chat_model:parent.chat_model||null});
    }
    parent.native_completion_ready=false;
    changed=true;
  }
  if(changed){saveChat();renderChat();scrollDown();}
}
async function submitModelToolTurn(m,el,signal) {
  if (!sessionV1 || !sessionId || !window.MikuchinNativeToolClient)
    throw Error("原生 Tool Calling 需要已验证的 Native 会话服务");
  const fixedSession=sessionId;
  if (signal?.aborted) return;
  try { await refreshCurrentSampling(); }
  catch (error) { console.warn("Native turn sampling refresh failed",error); }
  const stateless=window.polyIsStateless?.()===true;
  const history=apiMessages();
  // "无状态" disables the role/persona injection, not within-session context.
  // The original one-user-only projection caused the model to explicitly
  // report it had no prior image topic (confirmed in production Turn SQLite).
  const context=history;
  if (stateless && !context.some(x=>x.role==="user"))
    throw Error("当前无状态会话没有用户消息");
  const roleSystem=stateless ? null : await window.polyCharacterPrompt?.(context);
  if (roleSystem) context.unshift({role:roleSystem.role,content:roleSystem.content});
  if (signal?.aborted || fixedSession!==sessionId) return;
  // A regenerated variant always has its own fresh turn id.
  const turnId=makeSessionId();
  const cloud=chatProfile!=="local" ? window.MikuchinChatApi?.selected() : null;
  if(chatProfile!=="local" && (!cloud || cloud.revision!==chatRevision))throw Error("当前聊天 API 服务已变更，请重新选择并确认");
  const request={session_id:fixedSession,turn_id:turnId,
    ...(cloud?{chat_profile:cloud.id,chat_revision:chatRevision}:{}),
    model:cloud?.model||health.model,messages:context,reasoning_effort:settings.thinking,
    reasoning_budget_tokens:Math.min(16384,thinkingBudget(settings))};
  if (!(settings.temperature > 0)) request.temperature=0;
  else if (!samplingUntouched(settings))
    Object.assign(request,{temperature:+settings.temperature,
      top_p:+settings.top_p,top_k:+settings.top_k});
  if (settings.seed) request.seed=+settings.seed;
  m.chat_model=cloud?{name:cloud.name,model:cloud.model,online:true}:{name:health.model,model:health.model,online:false};
  m.native_turn_id=turnId;
  m.native_abort_requested=false;
  m.native_stream_active=true;
  m.native_tool_state="deciding";
  m.native_tool_finished=false;
  m.text="";
  saveChat(); // Persist the unique ID before the ONLY decision POST.
  updateAssistant(el,m,true);
  let decision;
  try {
    decision=await receiveNativeToolStream(request,m,el,fixedSession);
  } catch (error) {
    m.native_stream_active=false;
    // A read-only GET can reconcile an accepted POST without re-submitting.
    if(sessionId!==fixedSession)return;
    if(error.notSubmitted){
      delete m.native_turn_id;delete m.native_tool_state;m.native_tool_finished=true;
      m.error=error.message;saveChat();renderChat();return;
    }
    m.meta="请求连接中断，正在恢复任务状态";
    m.native_tool_error=String(error).slice(0,160);
    saveChat();renderChat();
    return;
  }
  if (sessionId!==fixedSession) return;
  applyNativeTurn(m,decision);
  if(m.native_background && m.native_completion_ready)
    deliverNativeBackgroundCompletions();
  if (m.native_abort_requested && window.MikuchinNativeToolClient.unfinished(m)) {
    await cancelActiveNativeTurn(m);
    return;
  }
  if (decision.state==="text_done" && roleSystem?.workflowInitPending)
    await window.polyWorkflowCommit?.(fixedSession);
  if (decision.state!=="awaiting_approval") return;
  if (!decision.approval_token) {
    m.text="在线生图尚未获得本次确认，未提交付费任务。";
    saveChat();renderChat();
    return;
  }
  // Gateway has frozen the provider/profile and request. A one-time consent
  // token is required server-side; model text cannot authorize online billing.
  const approved=await confirmNativePaidImage(
    decision.model_name || decision.profile_id || "在线图像模型") &&
    sessionId===fixedSession && !m.native_abort_requested;
  const action=approved ? "approve" : "cancel";
  const post={session_id:fixedSession};
  if (approved) post.approval_token=decision.approval_token;
  try {
    const after=await nativeTurnResponse(await fetch(
      nativeTurnPath(turnId)+"/"+action,{method:"POST",
        headers:headers(true),body:JSON.stringify(post)}));
    if (sessionId===fixedSession) applyNativeTurn(m,after);
  } catch (error) {
    // Uncertain approval never triggers a second POST; GET only from now on.
    m.text="在线服务确认状态未知，已停止自动提交；可在任务中心核查。";
    saveChat();renderChat();
  }
}

// An explicit, accessible confirmation dialog rather than window.confirm:
// works on mobile/embedded WebViews and is testable without CDP dialog hacks.
// Its safe default is always CANCEL, never automatic billing.
function confirmNativePaidImage(modelName) {
  return new Promise(resolve => {
    const dialog=document.createElement("dialog");
    dialog.id="native-paid-image-confirm";
    dialog.setAttribute("aria-labelledby","native-paid-title");
    dialog.style.cssText="width:min(92vw,440px);max-width:440px;box-sizing:border-box;" +
      "border:1px solid var(--border,#ddd);border-radius:14px;padding:22px;" +
      "background:var(--surface,#fff);color:var(--text,inherit);" +
      "box-shadow:0 12px 40px #0003;";
    dialog.innerHTML=`<h3 id="native-paid-title" style="margin:0 0 12px;">在线生图 · 单次确认</h3>
      <p style="margin:0 0 8px;">模型请求使用：<strong>${esc(String(modelName))}</strong></p>
      <p style="margin:0 0 18px;">本次请求可能产生费用；取消不会创建图像任务。批准只对这一次调用有效。</p>
      <div style="display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;">
        <button type="button" class="st-btn st-btn--secondary" id="native-paid-cancel">取消</button>
        <button type="button" class="st-btn" id="native-paid-approve">确认执行一次</button>
      </div>`;
    let finished=false;
    const decide=allow=>{
      if(finished)return;
      finished=true;
      if(dialog.open)dialog.close();
      dialog.remove();
      resolve(!!allow);
    };
    dialog.addEventListener("cancel",event=>{event.preventDefault();decide(false);});
    dialog.querySelector("#native-paid-cancel").onclick=()=>decide(false);
    dialog.querySelector("#native-paid-approve").onclick=()=>decide(true);
    document.body.appendChild(dialog);
    try {
      dialog.showModal();
      dialog.querySelector("#native-paid-cancel").focus();
    } catch(error) {
      console.warn("Online tool confirmation unavailable",error);
      decide(false);
    }
  });
}

let nativeTurnPolling=false;
async function refreshNativeToolTurns() {
  if (!sessionV1 || !sessionId || nativeTurnPolling || document.hidden ||
      !window.MikuchinNativeToolClient) return;
  deliverNativeBackgroundCompletions();
  const currentId=sessionId;
  const pending=messages.filter(m => m.role==="assistant" &&
    window.MikuchinNativeToolClient.unfinished(m) &&
    !(m.native_stream_active && busy?.msg===m)).slice(0,6);
  if (!pending.length) return;
  nativeTurnPolling=true;
  try {
    for (const m of pending) {
      const query=nativeTurnPath(m.native_turn_id)+
        "?session_id="+encodeURIComponent(currentId);
      const response=await fetch(query,{headers:headers(),cache:"no-store"});
      if (sessionId!==currentId) return;
      if (response.status===404 && Date.now()-(m.time || Date.now()) > 35_000) {
        m.native_tool_state="unavailable";m.native_tool_finished=true;
        m.text="未找到这次模型工具请求；没有自动重复提交。";
        saveChat();renderChat();
        continue;
      }
      if (!response.ok) continue;
      const turn=await response.json();
      if (turn.session_id!==currentId || turn.turn_id!==m.native_turn_id) continue;
      if (turn.state==="awaiting_approval" && !turn.approval_token) {
        m.text="在线生图等待原始页面确认；未收费，可取消本次请求后重新提问。";
      } else {
        const job=turn.job || {};
        const signature=JSON.stringify([turn.state,turn.text,turn.error,
          turn.start_text,turn.start_state,
          job.id,job.state,job.phase,job.result?.image_file]);
        if (m.native_poll_signature!==signature) {
          m.native_poll_signature=signature;
          applyNativeTurn(m,turn);
          if(m.native_background && m.native_completion_ready)
            deliverNativeBackgroundCompletions();
        }
      }
    }
  }catch(error){console.warn("Read-only native tool poll failed",error);}
  finally{nativeTurnPolling=false;}
}

async function submitAutoChatImage(m,action,instruction,signal) {
  if (!sessionV1 || !sessionId || health.chat_image_jobs !== true)
    throw Error("当前聊天尚未连接可用的 Native 会话图像任务服务。");
  if (!health.image_worker_ready)
    throw Error("图像 Worker 尚未就绪，未提交生图请求。");
  const fixedSession=sessionId;
  const prompt=instruction; // Preserve the current session KV; never overwrite it with a rewrite prompt.
  if (signal.aborted) return;
  const plan=await window.polyNativeChatImageRequest(prompt);
  if (sessionId !== fixedSession) throw Error("会话已切换，未提交生图任务。");
  // Local models can run automatically. Online API calls may charge money.
  if (plan.online && !confirm("这次生图将调用在线服务，可能产生费用。确认提交一次？")) {
    m.text="已取消在线生图请求，未调用图像 API。";return;
  }
  const requestId=makeSessionId();
  const t={id:requestId,name:"生成图片",state:"running",ok:null,
    at:0,rat:0,created_at:Date.now(),image_request_id:requestId,
    image_prompt:prompt,result:"等待图像 Worker 接收任务"};
  m.tools=[t];m.text="正在提交图像任务…";
  saveChat(); // Persist the idempotency key BEFORE the HTTP POST.
  const response=await fetch("v1/mikuchin/image-jobs",{method:"POST",headers:headers(true),
    // Never abort a request that could have already reached a paid provider.
    body:JSON.stringify({action:"chat_submit",session_id:fixedSession,
      request_id:requestId,request:plan.request,edit_previous:action==="edit"})});
  if (!response.ok) {
    const data=await response.json().catch(()=>({}));
    t.state="error";t.ok=false;
    t.result=data.error?.message || ("任务未被接受：HTTP "+response.status);
    m.text="图像任务提交失败，没有自动重试。";
    throw Error(t.result);
  }
  const job=await response.json();
  t.image_job_id=job.id;
  m.text="正在生成图片，完成后会显示在当前会话中。";
  saveChat();
}

$("composer").onsubmit = (e) => { e.preventDefault(); send(); };
$("stop-btn").onclick = () => {
  if (!busy) return;
  busy.controller.abort();
  if (busy.msg?.native_turn_id) {
    busy.msg.native_abort_requested=true;
    void cancelActiveNativeTurn(busy.msg);
  }
};
async function cancelActiveNativeTurn(m) {
  if (!sessionId || !m?.native_turn_id || !window.MikuchinNativeToolClient?.unfinished(m))
    return;
  const id=m.native_turn_id;
  const currentId=sessionId;
  try {
    const result=await nativeTurnResponse(await fetch(nativeTurnPath(id)+"/cancel",{
      method:"POST",headers:headers(true),body:JSON.stringify({session_id:currentId})}));
    if (sessionId===currentId && m.native_turn_id===id)
      applyNativeTurn(m,result);
  }catch(error) {
    // The request may not yet have reached SQLite, or the Worker may have
    // already claimed it. Never pretend a billable request was cancelled.
    console.warn("Native tool cancellation not confirmed",error);
  }
}
async function cancelNativeChatImage(tool) {
  if (tool?.native_turn_id) {
    if (!sessionId || !["running","writing"].includes(tool.state)) return;
    if (!confirm("取消本次工具调用？只可撤回尚未由 Worker 认领的任务；在线请求一旦发送不能撤回。")) return;
    try {
      const turn=await nativeTurnResponse(await fetch(
        nativeTurnPath(tool.native_turn_id)+"/cancel",{
          method:"POST",headers:headers(true),body:JSON.stringify({session_id:sessionId})}));
      const m=messages.find(x=>x.native_turn_id===tool.native_turn_id);
      if(m) applyNativeTurn(m,turn);
    }catch(error){toast("warn","无法取消",String(error));}
    return;
  }
  if (!sessionId || !tool?.image_request_id || tool.state !== "running") return;
  if (!confirm("仅能取消 Worker 尚未认领的排队任务。已经发送至在线服务的请求无法保证撤回，确认尝试取消？"))
    return;
  try {
    const response=await fetch("v1/mikuchin/image-jobs",{method:"POST",
      headers:headers(true),body:JSON.stringify({action:"chat_cancel",session_id:sessionId,
                                                 request_id:tool.image_request_id})});
    const payload=await response.json();
    if (!response.ok) throw Error(payload.error?.message || `HTTP ${response.status}`);
    tool.state="error";tool.ok=false;tool.result="已取消尚未执行的排队任务";
    saveChat();renderChat();
  }catch(error){toast("warn","无法取消",String(error));}
}

async function describeNativeChatImage(message, tool, currentId) {
  // Local vision only, one bounded follow-up, with all image tools disabled.
  // Persist the 'requested' marker before this async operation to avoid
  // repeating it after a reload. A failed vision call never retries generation.
  if (!health.images || !tool.image_file || !window.MikuchinSecureImages) return;
  chatImageVisionPending = true;
  try {
    const path="v1/images/files/"+tool.image_file;
    const blob=await window.MikuchinSecureImages.prefetch(path);
    const image=await createImageBitmap(blob);
    const scale=Math.min(1,768/Math.max(image.width,image.height));
    const canvas=document.createElement("canvas");
    canvas.width=Math.max(1,Math.round(image.width*scale));
    canvas.height=Math.max(1,Math.round(image.height*scale));
    canvas.getContext("2d").drawImage(image,0,0,canvas.width,canvas.height);
    image.close?.();
    const dataUrl=canvas.toDataURL("image/jpeg",0.8);
    // Keep the same session context that was active before the GPU handoff.
    // The generated image is provided as a new multimodal user turn; never
    // start another image tool, and never send a stale image to another chat.
    if (sessionId !== currentId || messages.indexOf(message) !== messages.length - 1) return;
    const tailMessages = apiMessages().slice(0, -1).slice(-24);
    tailMessages.push({role:"user", content:[
      {type:"text",text:"This image was just generated for the user's latest request. Refer to the actual visible image and the previous conversation. Reply naturally in the user's language in at most 120 Chinese characters (or similar length), and invite a specific follow-up change. Do not invent invisible details or generate another image."},
      {type:"image_url",image_url:{url:dataUrl}}]});
    const response=await fetch("v1/chat/completions",{method:"POST",headers:headers(true),
      body:JSON.stringify({model:health.model,stream:false,reasoning_effort:"none",
        reasoning_budget_tokens:0,max_tokens:256,
        strata_session_id:currentId,strata_image_tool:false,strata_mcp:false,
        messages:tailMessages})});
    if (!response.ok) throw Error("视觉理解 HTTP "+response.status);
    const data=await response.json();
    const caption=String(data.choices?.[0]?.message?.content || "").trim();
    if (!caption) throw Error("视觉理解没有返回正文");
    tool.vision_state="done";
    if (sessionId===currentId) {
      message.text=caption.slice(0,1200);
      saveChat();renderChat();
    }
  }catch(error) {
    tool.vision_state="failed";
    tool.vision_error=String(error).slice(0,140);
    if(sessionId===currentId){message.text="图片已生成；本次视觉理解未完成。";saveChat();renderChat();}
  } finally { chatImageVisionPending = false; }
}
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); if (!e.repeat) send(); }
});
function autosize() { const t = $("input"); t.style.height = "auto"; t.style.height = `${Math.min(t.scrollHeight, innerHeight * 0.4)}px`; }
$("input").addEventListener("input", autosize);

$("new-btn").onclick = async () => {
  if (sessionTransition || !detachNativeTurnForNavigation()) {
    toast("warn", "正在执行请求", "请先完成当前操作。"); return;
  }
  if (sessionV1) {
    const previous = sessionId;
    const previousSettings = settings;
    const previousChatProfile = chatProfile, previousChatRevision=chatRevision;
    const button = $("new-btn");
    button.disabled = true;
    sessionTransition = true;
    $("send-btn").disabled = true;
    try {
      // Fail visibly if an unreachable remote session save or character API
      // stalls; never leave a phantom session pointer with old messages.
      await Promise.race([sessionSaveChain, new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Saving the previous chat timed out")), 10000))]);
      // Another device may have changed the default since this page was opened.
      try { await loadGlobalSampling(); } catch (e) { console.warn("Default refresh failed", e); }
      sessionId = makeSessionId(); chatProfile = "local"; chatRevision=""; window.MikuchinChatApi?.render();
      settings = {...globalSampling};
      store.set("session-id", sessionId);
      await window.polyCharacterNewSession?.();
      messages = [];
      attachments = [];
      store.set("chat", []);
      renderAttachments();
      renderChat();
      try { await refreshSessionPicker(); }
      catch (e) { console.warn("New chat created; sidebar refresh failed", e); }
      toast("info", "New chat", "Previous conversations remain in the history.");
    } catch (e) {
      sessionId = previous;
      chatProfile = previousChatProfile; chatRevision=previousChatRevision; window.MikuchinChatApi?.render();
      settings = previousSettings;
      store.set("session-id", previous);
      window.polyCharacterRefresh?.();
      toast("error", "Could not create a new chat", String(e), 6500);
    } finally {
      sessionTransition = false;
      button.disabled = false;
      $("send-btn").disabled = !!busy;
      window.MikuchinChatApi?.render();
    }
    return;
  }
  if (!messages.length) return;
  const backup = messages;
  messages = [];
  settings = {...globalSampling};
  saveChat();
  renderChat();
  toast("info", "New chat", "The last one was cleared.", 6000, {label: "Undo", run: () => { messages = backup; saveChat(); renderChat(); }});
};
$("export-btn").onclick = () => {
  if (!messages.length) { toast("info", "Nothing to save yet"); return; }
  const tools = (m) => (m.tools || []).filter((t) => t.result != null).map((t) =>
    `<details><summary>Tool ${t.server ? `${t.server} / ` : ""}${t.tool || t.name}${t.ok ? "" : " (error)"}</summary>\n\n` +
    `\`\`\`json\n${JSON.stringify(t.arguments || {}, null, 2)}\n\`\`\`\n\n\`\`\`\n${t.result}\n\`\`\`\n\n</details>\n\n`).join("");
  const md = messages.map((m) => m.role === "user" ? `## You\n\n${m.text}\n` :
    `## ${m.chat_model?.name || health.model}\n\n${m.reasoning ? `<details><summary>Thinking</summary>\n\n${m.reasoning}\n\n</details>\n\n` : ""}${tools(m)}${m.text || m.error || ""}\n`).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([md], {type: "text/markdown"}));
  a.download = `strata-chat-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};

// pictures and text files: the attach button, dropping them on the chat, or pasting a picture (issue #30)
const TEXT_EXT = /\.(txt|md|markdown|rst|tex|py|pyi|ipynb|js|mjs|cjs|ts|tsx|jsx|vue|svelte|json|jsonl|csv|tsv|log|ya?ml|toml|ini|cfg|conf|env|xml|html?|css|scss|less|c|cc|cpp|cxx|h|hh|hpp|cu|cuh|rs|go|java|kt|kts|swift|rb|php|pl|lua|r|jl|scala|sql|sh|bash|zsh|fish|ps1|psm1|bat|cmd|diff|patch|gradle|cmake|mk|dockerfile|gitignore|proto|graphql)$/i;
const MAX_TEXT_FILE = 512 * 1024;
function isTextFile(f) {
  return f.type.startsWith("text/") || /json|xml|javascript|yaml|toml|x-sh|x-python/.test(f.type) ||
         TEXT_EXT.test(f.name) || /(^|[\\/])(makefile|dockerfile|readme|license)$/i.test(f.name);
}
function addFiles(files) {
  for (const f of files) {
    if (f.type.startsWith("image/")) {
      if (!chatVisionAvailable()) { toast("warn", "Pictures are off", "This model was set up for text only."); continue; }
      if (f.size > 20e6) { toast("warn", "Picture too large", `${f.name} is over 20 MB.`); continue; }
      const r = new FileReader();
      r.onload = () => { attachments.push({kind: "image", name: f.name || "pasted image", url: r.result}); renderAttachments(); };
      r.readAsDataURL(f);
      continue;
    }
    if (!isTextFile(f)) { toast("warn", "Not a text file", `${f.name}: attach text files (code, notes, logs, data)${chatVisionAvailable() ? " or pictures" : ""}.`); continue; }
    if (f.size > MAX_TEXT_FILE) { toast("warn", "File too large", `${f.name} is over 512 KB.`); continue; }
    const r = new FileReader();
    r.onload = () => {
      const text = String(r.result);
      if (text.includes("\u0000")) { toast("warn", "Not a text file", `${f.name} looks like a binary file.`); return; }
      attachments.push({kind: "file", name: f.name, text});
      renderAttachments();
    };
    r.readAsText(f);
  }
}
// a file's text in the message, fenced with more backticks than it contains itself
function fileBlock(f) {
  const longest = Math.max(2, ...(f.text.match(/`+/g) || []).map((s) => s.length));
  const fence = "`".repeat(longest + 1);
  return `File: ${f.name}\n${fence}\n${f.text}\n${fence}`;
}
function userText(m) {
  const files = (m.files || []).filter((f) => f.text != null);
  return [m.text, ...files.map(fileBlock)].filter((s) => s).join("\n\n");
}
function renderAttachments() {
  const box = $("attachments");
  box.hidden = !attachments.length;
  box.innerHTML = "";
  attachments.forEach((a, i) => {
    const c = document.createElement("span");
    c.className = "chip";
    c.innerHTML = icon(a.kind === "file" ? "attach" : "image", "st-icon st-icon--sm");
    c.append(a.name);
    const x = document.createElement("button");
    x.type = "button"; x.className = "st-btn st-btn--icon"; x.setAttribute("aria-label", "Remove");
    x.innerHTML = icon("trash");
    x.onclick = () => { attachments.splice(i, 1); renderAttachments(); };
    c.appendChild(x);
    box.appendChild(c);
  });
}
$("attach-btn").onclick = () => $("file").click();
// drop files on the chat or the message box
for (const id of ["chat", "composer"]) {
  const el = $(id);
  el.addEventListener("dragover", (e) => {
    if (![...(e.dataTransfer || {}).types || []].includes("Files")) return;
    e.preventDefault();
    $("composer").classList.add("dragging");
  });
  el.addEventListener("dragleave", () => $("composer").classList.remove("dragging"));
  el.addEventListener("drop", (e) => {
    $("composer").classList.remove("dragging");
    if (!e.dataTransfer || !e.dataTransfer.files.length) return;
    e.preventDefault();
    addFiles(e.dataTransfer.files);
    $("input").focus();
  });
}
$("file").onchange = () => { addFiles($("file").files); $("file").value = ""; };
$("input").addEventListener("paste", (e) => {
  if (!chatVisionAvailable()) return;
  const files = [...(e.clipboardData || {}).files || []].filter((f) => f.type.startsWith("image/"));
  if (files.length) { e.preventDefault(); addFiles(files); }
});

// ------------------------------------------------------------------ the sampling drawer
function openDrawer(open) {
  $("drawer").dataset.open = String(open);
  $("drawer").setAttribute("aria-hidden", String(!open));
  $("scrim").hidden = !open;
  if (open) { loadDrawer(); loadMcp(); }
}
function loadDrawer(s = settings) {
  for (const b of $("s-thinking").children) b.setAttribute("aria-checked", String(b.dataset.v === s.thinking));
  $("s-budget").value = s.thinking === "none" ? 0 : s.budget;
  $("s-temp").value = s.temperature; $("s-topp").value = s.top_p; $("s-topk").value = s.top_k;
  $("s-seed").value = s.seed;
  $("s-show").setAttribute("aria-checked", String(!!s.show));
  $("s-esp").setAttribute("aria-checked", String(s.esp !== false));
  $("esp-row").hidden = !projectionLoaded();
  $("s-mcp").setAttribute("aria-checked", String(s.mcp !== false));
  outputs();
}
// the engine was started with the experimental-speed-projection control vector (INFO cvec=...)
function projectionLoaded() {
  const c = lastMetrics && lastMetrics.engine ? lastMetrics.engine.cvec : 0;
  return !!c && c !== "0";
}
function outputs() {
  const t = +$("s-temp").value;
  $("o-temp").textContent = t === 0 ? "0 · greedy" : t.toFixed(2);
  $("o-topp").textContent = (+$("s-topp").value).toFixed(2);
  $("o-topk").textContent = $("s-topk").value;
  const sel = [...$("s-thinking").children].find((b) => b.getAttribute("aria-checked") === "true");
  $("s-budget").disabled = !sel || sel.dataset.v === "none";
  for (const id of ["s-topp", "s-topk"]) $(id).disabled = t === 0;
}
for (const b of $("s-thinking").children) b.onclick = () => {
  for (const x of $("s-thinking").children) x.setAttribute("aria-checked", String(x === b));
  $("s-budget").value = THINKING_BUDGET_TOKENS[b.dataset.v];
  outputs();
};
for (const id of ["s-temp", "s-topp", "s-topk"]) $(id).oninput = outputs;
$("s-show").onclick = () => $("s-show").setAttribute("aria-checked", String($("s-show").getAttribute("aria-checked") !== "true"));
$("s-esp").onclick = () => $("s-esp").setAttribute("aria-checked", String($("s-esp").getAttribute("aria-checked") !== "true"));
$("s-mcp").onclick = () => $("s-mcp").setAttribute("aria-checked", String($("s-mcp").getAttribute("aria-checked") !== "true"));
// Both Apply and Set default must validate the exact same sampling snapshot.
function readDrawerSampling() {
  const sel = [...$("s-thinking").children].find((b) => b.getAttribute("aria-checked") === "true");
  const thinking = sel?.dataset.v || "low";
  const budget = thinking === "none" ? 0 : Number($("s-budget").value);
  if (!Number.isInteger(budget) || (thinking !== "none" && budget < 1) || budget > 262144) {
    throw Error("Choose a whole number from 1 to 262144 for the thinking budget.");
  }
  return {thinking, budget, temperature: +$("s-temp").value, top_p: +$("s-topp").value,
                top_k: +$("s-topk").value, max: "",
                seed: $("s-seed").value.trim() ? +$("s-seed").value : "",
                show: $("s-show").getAttribute("aria-checked") === "true",
                esp: $("s-esp").getAttribute("aria-checked") === "true",
                mcp: $("s-mcp").getAttribute("aria-checked") === "true"};
}
$("s-reset").onclick = () => loadDrawer(globalSampling);
$("s-default").onclick = async () => {
  if (busy) { toast("warn", "Finish the response before changing sampling"); return; }
  if (!sessionV1) { toast("error", "Chat history unavailable", "Connect to the server to save shared defaults."); return; }
  let next;
  try { next = readDrawerSampling(); }
  catch (e) { toast("error", "Invalid sampling", e.message); return; }
  const button = $("s-default"); button.disabled = true;
  try {
    const r = await fetch("v1/strata/sampling-default", {
      method: "POST", headers: headers(true), body: JSON.stringify({sampling: next})});
    if (!r.ok) {
      const error = await r.json().catch(() => ({}));
      throw Error(error.error?.message || "HTTP " + r.status);
    }
    globalSampling = {...DEFAULTS, ...(await r.json()).sampling};
    toast("success", "Default saved", "New chats on any device use these settings. Current chat is unchanged.");
  } catch (e) { toast("error", "Could not save default sampling", String(e), 6500); }
  finally { button.disabled = false; }
};
$("s-apply").onclick = async () => {
  if (busy) { toast("warn", "Finish the response before changing sampling"); return; }
  if (!sessionV1 || !sessionId) { toast("error", "Chat history unavailable", "Connect to the server before saving conversation settings."); return; }
  let next;
  try { next = readDrawerSampling(); }
  catch (e) { toast("error", "Invalid sampling", e.message); return; }
  const button = $("s-apply"); button.disabled = true;
  try {
    const r = await fetch("v1/strata/sessions/" + encodeURIComponent(sessionId), {
      method: "POST", headers: headers(true), body: JSON.stringify({action: "sampling", sampling: next})});
    if (!r.ok) {
      const error = await r.json().catch(() => ({}));
      throw Error(error.error?.message || "HTTP " + r.status);
    }
    settings = next;
    openDrawer(false);
    toast("success", "Sampling saved", "This conversation only; new chats use your saved default.");
    await refreshSessionPicker();
  } catch (e) { toast("error", "Could not save conversation sampling", String(e), 6500); }
  finally { button.disabled = false; }
};
$("sampling-btn").onclick = () => openDrawer(true);
$("drawer-close").onclick = () => openDrawer(false);
$("scrim").onclick = () => openDrawer(false);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("drawer").dataset.open === "true") openDrawer(false); });

// ------------------------------------------------------------------ start
setBusy(false);
renderChat();
const startQuestion = new URLSearchParams(location.search).get("q");   // /?q=... starts a chat (a shortcut)
if (startQuestion) history.replaceState(null, "", location.pathname + location.hash);
loadModels();
loadHealth().then(enableServerSessions).then(loadMcp).then(() => { if (startQuestion) { $("input").value = startQuestion; send(); } });
showTab(location.hash.slice(1) || "chat");
poll();

// Live language changes also update the model-specific welcome subtitle.
document.addEventListener('mikuchin-language-changed', () => {
  if (typeof lastMetrics !== 'undefined' && lastMetrics && tab === 'monitor') render(lastMetrics);
  const line = document.getElementById('chat-empty-sub');
  if (line?.dataset.model) line.textContent = line.dataset.model + ' ' + window.MikuchinI18n.translate('runs on this PC. Nothing leaves it.');
});
