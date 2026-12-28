// Custom web_server interface. ESPHome serves this at /0.js and app.css at /0.css.
// The same file runs on every device: cards are built from whatever the device reports.
//
// Data flow:
//   device -> browser: GET /events stays open and the device pushes text messages
//     (server-sent events). "ping" carries the name and uptime, "state" carries one
//     entity as JSON, and "log" carries one log line.
//   browser -> device: POST /<domain>/<entity name>/<action>?<parameters>,
//     for example POST /light/tmrhrhesp013%20Flash/turn_on?brightness=128

const app = document.querySelector("esp-app") || document.body;
const entities = new Map(); // id -> { e: merged data, card/row, update() }
const MAX_LOG = 400;
const MAX_POINTS = 600;

document.documentElement.lang = "en";
document.head.append(
  h("meta", { name: "viewport", content: "width=device-width,initial-scale=1" }),
  h("meta", { name: "color-scheme", content: "only light" })
);

// ---------- helpers ----------

// Creates an HTML element. Text is always added as plain text, never parsed as HTML,
// so an entity name or log line cannot inject code into the page.
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.filter((k) => k != null));
  return el;
}

// SVG elements need their own namespace, so h() cannot create them.
function svg(tag, attrs) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}

const title = (s) => {
  s = String(s ?? "").replace(/_/g, " ").toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

function duration(s) {
  s = Math.floor(s);
  const d = Math.floor(s / 86400), hr = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
  if (d) return `${d}d ${hr}h`;
  if (hr) return `${hr}h ${m}m`;
  return m ? `${m}m ${s % 60}s` : `${s}s`;
}

let toastTimer;
function toast(msg) {
  ui.toast.textContent = msg;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (ui.toast.hidden = true), 5000);
}

// Sends one command to the device. On failure a message is shown and the control returns
// to the last known state.
async function send(e, action, params) {
  const q = params ? "?" + new URLSearchParams(params).toString().replace(/\+/g, "%20") : "";
  const path = "/" + e.id.split("/").map(encodeURIComponent).join("/") + "/" + action + q;
  try {
    const r = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return true;
  } catch (err) {
    toast(`${label(e)} didn't respond (${err.message}). Check the connection and try again.`);
    entities.get(e.id)?.update(); // put the control back to the last known state
    return false;
  }
}

// ---------- names ----------

// Entity names usually repeat the device name ("tmrhrhesp001 Temperature"), so it is
// removed for display.
let prefix = "";
function findPrefix() {
  const n = {};
  for (const { e } of entities.values()) {
    const w = e.name.split(" ")[0];
    if (/\d/.test(w)) n[w] = (n[w] || 0) + 1;
  }
  const best = Object.keys(n).sort((a, b) => n[b] - n[a])[0];
  prefix = best && n[best] > 1 ? best : "";
}
function label(e) {
  let s = e.name;
  for (const p of [prefix, device.title]) {
    if (!p || s === p) continue;
    if (s.startsWith(p + " ")) s = s.slice(p.length + 1);
    else if (s.endsWith(" " + p)) s = s.slice(0, -p.length - 1);
  }
  return s;
}

// ---------- controls ----------

// Each control returns { el, update }: the element to place on the page, and a function that
// redraws it from the current data in e.
function toggle(e, isOn, set) {
  const b = h("button", { class: "toggle", role: "switch", type: "button" });
  b.onclick = () => {
    const on = b.getAttribute("aria-checked") !== "true";
    b.setAttribute("aria-checked", on);
    set(on);
  };
  return {
    el: b,
    update() {
      b.setAttribute("aria-checked", isOn(e));
      b.setAttribute("aria-label", label(e));
    },
  };
}

// Slider that ignores incoming state while it is being dragged.
function slider(e, name, o) {
  const out = h("output");
  const input = h("input", { type: "range", "aria-label": name });
  const row = h("label", { class: "slider" }, h("span", null, name), out, input);
  let held = 0;
  const show = () => {
    out.textContent = o.fmt(+input.value);
    const span = input.max - input.min || 1;
    input.style.setProperty("--fill", ((input.value - input.min) / span) * 100 + "%");
  };
  input.oninput = () => { held = Infinity; show(); };
  input.onchange = () => {
    held = Date.now() + 1500;
    o.set(+input.value);
    setTimeout(() => self.update(), 1600); // settle on what the device reports
  };
  const self = {
    el: row,
    update() {
      const v = o.get(e);
      row.hidden = v == null || Number.isNaN(+v);
      if (row.hidden || Date.now() < held) return;
      input.min = o.min(e); input.max = o.max(e); input.step = o.step ? o.step(e) : 1;
      input.value = v;
      show();
    },
  };
  return self;
}

function dropdown(e, name, options, get, set) {
  const s = h("select", { "aria-label": name });
  s.onchange = () => set(s.value);
  const row = h("label", { class: "field" }, name ? h("span", null, name) : null, s);
  let have = "";
  return {
    el: row,
    update() {
      const opts = options(e) || [];
      row.hidden = !opts.length;
      const cur = get(e) ?? "";
      const all = opts.includes(cur) ? opts : [cur, ...opts];
      if (have !== JSON.stringify(all)) {
        have = JSON.stringify(all);
        s.replaceChildren(...all.map((v) => h("option", { value: v }, title(v) === v.toUpperCase() ? v : pretty(v))));
      }
      s.value = cur;
    },
  };
}
// Only SHOUTING_CASE values are reshaped. Names typed in the config are left alone.
const pretty = (v) => (/^[A-Z][A-Z_]+$/.test(v) ? title(v) : v || "Not set");

function field(e, attrs, get, set) {
  const input = h("input", { ...attrs, autocomplete: "off" });
  const save = h("button", { type: "submit" }, "Set");
  const form = h("form", { class: "field" }, input, save);
  let dirty = false;
  input.oninput = () => (dirty = true);
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    if (await send(e, "set", { value: set ? set(input.value) : input.value })) dirty = false;
  };
  return {
    el: form,
    update() {
      input.setAttribute("aria-label", label(e));
      if (!dirty) input.value = get(e);
    },
  };
}

function actions(e, list) {
  const row = h("div", { class: "actions" },
    ...list.map(([text, act, params]) => h("button", { type: "button", onclick: () => send(e, act, params) }, text)));
  return { el: row, update() {} };
}

// Restart, shutdown, reset and upload buttons need a second press within 4 seconds.
function pressButton(e) {
  const risky = /restart|shutdown|reset|safe mode|upload/i.test(e.name + e.icon);
  const b = h("button", { type: "button" });
  let armed = 0;
  const idle = () => { armed = 0; b.classList.remove("armed"); b.textContent = label(e); };
  b.onclick = async () => {
    if (risky && !armed) {
      b.classList.add("armed");
      b.textContent = `Confirm: ${label(e)}`;
      armed = setTimeout(idle, 4000);
      return;
    }
    clearTimeout(armed);
    idle();
    if (await send(e, "press")) toast(`${label(e)} sent`);
  };
  return { el: b, update: () => armed || idle() };
}

// ---------- sensor history ----------

// Small line graph of the readings received since the page was opened. The device stores no
// history, so reloading the page starts the graph again.
function sparkline(e) {
  const W = 240, H = 44;
  const line = svg("polyline", { class: "spark-line" });
  const dot = svg("circle", { class: "spark-dot", r: 4 });
  const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", "aria-hidden": "true" });
  const dots = svg("svg", { class: "spark-over", "aria-hidden": "true" });
  s.append(line);
  dots.append(dot);
  const tip = h("div", { class: "tip" });
  const el = h("div", { class: "spark" }, s, dots, tip);
  const pts = [];
  let hover = null;

  function draw() {
    el.hidden = pts.length < 3;
    if (el.hidden) return;
    let lo = Infinity, hi = -Infinity;
    for (const p of pts) { lo = Math.min(lo, p.v); hi = Math.max(hi, p.v); }
    const mid = (lo + hi) / 2;
    // A minimum span keeps tiny jitter from filling the chart.
    const span = Math.max(hi - lo, Math.abs(mid) * 0.01, 1e-6);
    const t0 = pts[0].t, dt = pts[pts.length - 1].t - t0 || 1;
    const x = (p) => ((p.t - t0) / dt) * W;
    const y = (p) => H / 2 - ((p.v - mid) / span) * (H - 12);
    line.setAttribute("points", pts.map((p) => x(p).toFixed(1) + "," + y(p).toFixed(1)).join(" "));
    dot.style.display = tip.style.display = hover == null ? "none" : "";
    if (hover != null) {
      let p = pts[0];
      for (const q of pts) if (Math.abs(x(q) / W - hover) < Math.abs(x(p) / W - hover)) p = q;
      const fx = (x(p) / W) * 100;
      dot.setAttribute("cx", fx + "%");
      dot.setAttribute("cy", (y(p) / H) * 100 + "%");
      tip.textContent = `${p.s} at ${new Date(p.t).toLocaleTimeString()}`;
      tip.style.left = Math.min(Math.max(fx, 25), 75) + "%";
    }
  }
  el.onpointermove = (ev) => {
    const r = el.getBoundingClientRect();
    hover = (ev.clientX - r.left) / r.width;
    draw();
  };
  el.onpointerleave = () => { hover = null; draw(); };
  return {
    el,
    update() { draw(); },
    push() {
      if (typeof e.value !== "number") return;
      pts.push({ t: Date.now(), v: e.value, s: e.state });
      if (pts.length > MAX_POINTS) pts.shift();
    },
  };
}

// ---------- cards, one per kind of entity ----------

const on = (e) => e.state === "ON" || e.value === true;
const pct = (v) => Math.round(v) + "%";
const deg = (e, v) => (v == null || v === "NA" ? "No reading" : v + "°");

function sensorText(e) {
  if (e.value == null || e.state === "NA") return null;
  if (e.uom === "s" && /uptime/i.test(e.name)) return [duration(e.value), ""];
  const u = e.uom || "";
  return [u && e.state.endsWith(u) ? e.state.slice(0, -u.length).trim() : e.state, u];
}

const hex = (c) => "#" + [c.r, c.g, c.b].map((v) => Math.round(v || 0).toString(16).padStart(2, "0")).join("");

// The key is the ESPHome domain. Each function fills in card c for entity e.
const kinds = {
  sensor(e, c) {
    const num = h("span", { class: "num" }), unit = h("span", { class: "unit" });
    c.spark = sparkline(e);
    c.body.append(h("p", { class: "reading" }, num, unit), c.spark.el);
    c.parts.push(c.spark, {
      update() {
        const t = sensorText(e);
        c.el.classList.toggle("missing", !t);
        num.textContent = t ? t[0] : "No reading";
        unit.textContent = t ? t[1] : "";
      },
    });
  },
  binary_sensor(e, c) {
    c.status = () => (on(e) ? "On" : "Off");
    c.lit = () => on(e);
  },
  text_sensor(e, c) {
    const p = h("p", { class: "text" });
    c.body.append(p);
    c.parts.push({ update() { p.textContent = e.state || "Nothing yet"; } });
  },
  switch(e, c) {
    c.lit = () => on(e);
    c.status = () => (on(e) ? "On" : "Off");
    c.side(toggle(e, on, (v) => send(e, v ? "turn_on" : "turn_off")));
  },
  light(e, c) {
    c.lit = () => on(e);
    c.status = () => (!on(e) ? "Off" : e.brightness != null ? `On at ${pct(e.brightness / 2.55)}` : "On");
    c.side(toggle(e, on, (v) => send(e, v ? "turn_on" : "turn_off")));
    c.add(slider(e, "Brightness", {
      get: (e) => e.brightness, min: () => 1, max: () => 255,
      fmt: (v) => pct(v / 2.55), set: (v) => send(e, "turn_on", { brightness: v }),
    }));
    const pick = h("input", { type: "color", "aria-label": "Color" });
    pick.onchange = () => {
      const n = parseInt(pick.value.slice(1), 16);
      send(e, "turn_on", { r: n >> 16, g: (n >> 8) & 255, b: n & 255 });
    };
    const row = h("label", { class: "field color" }, h("span", null, "Color"), pick);
    c.add({
      el: row,
      update() {
        row.hidden = e.color?.r == null;
        if (row.hidden) return c.el.style.removeProperty("--lit");
        if (document.activeElement !== pick) pick.value = hex(e.color);
        c.el.style.setProperty("--lit", hex(e.color));
      },
    });
    c.add(slider(e, "Warmth", {
      get: (e) => e.color_temp, min: () => 153, max: () => 500,
      fmt: (v) => Math.round(1e6 / v / 50) * 50 + " K", set: (v) => send(e, "turn_on", { color_temp: v }),
    }));
    c.add(dropdown(e, "Effect", (e) => (e.effects?.length > 1 ? e.effects : []),
      (e) => e.effect || "None", (v) => send(e, "turn_on", { effect: v })));
  },
  fan(e, c) {
    c.lit = () => on(e);
    c.status = () => (!on(e) ? "Off" : e.speed_count > 1 ? `On, speed ${e.speed_level} of ${e.speed_count}` : "On");
    c.side(toggle(e, on, (v) => send(e, v ? "turn_on" : "turn_off")));
    c.add(slider(e, "Speed", {
      get: (e) => (e.speed_count > 1 ? e.speed_level : null), min: () => 1, max: (e) => e.speed_count,
      fmt: String, set: (v) => send(e, "turn_on", { speed_level: v }),
    }));
    const osc = toggle(e, (e) => !!e.oscillation, (v) => send(e, "turn_on", { oscillation: v ? "ON" : "OFF" }));
    const row = h("div", { class: "field" }, h("span", null, "Oscillate"), osc.el);
    c.add({
      el: row,
      update() {
        row.hidden = e.oscillation == null;
        osc.update();
        osc.el.setAttribute("aria-label", "Oscillate");
      },
    });
  },
  cover(e, c) {
    c.status = () => (/IDLE/i.test(e.current_operation || "IDLE") ? title(e.state) : title(e.current_operation));
    c.add(actions(e, [["Open", "open"], ["Stop", "stop"], ["Close", "close"]]));
    for (const k of ["position", "tilt"])
      c.add(slider(e, title(k), {
        get: (e) => (e[k] == null ? null : e[k] * 100), min: () => 0, max: () => 100,
        fmt: pct, set: (v) => send(e, "set", { [k]: v / 100 }),
      }));
  },
  lock(e, c) {
    c.status = () => title(e.state);
    c.add(actions(e, [["Lock", "lock"], ["Unlock", "unlock"]]));
  },
  number(e, c) {
    if (e.mode === 1) {
      c.status = () => e.state;
      return c.add(field(e, { type: "number", min: e.min_value, max: e.max_value, step: e.step },
        (e) => (e.value === "NaN" ? "" : e.value)));
    }
    const decimals = (String(e.step).split(".")[1] || "").length;
    c.add(slider(e, "Set to", {
      get: (e) => (e.value === "NaN" ? e.min_value : e.value),
      min: (e) => e.min_value, max: (e) => e.max_value, step: (e) => e.step,
      fmt: (v) => v.toFixed(decimals) + (e.uom ? " " + e.uom : ""), set: (v) => send(e, "set", { value: v }),
    }));
  },
  select(e, c) {
    c.add(dropdown(e, "", (e) => e.option, (e) => e.value, (v) => send(e, "set", { option: v })));
  },
  text(e, c) {
    if (e.mode === 1) c.status = () => e.state;
    c.add(field(e, {
      type: e.mode === 1 ? "password" : "text",
      minlength: e.min_length, maxlength: e.max_length, pattern: e.pattern || null,
    }, (e) => e.value));
  },
  date(e, c) { c.add(field(e, { type: "date" }, (e) => e.value)); },
  time(e, c) {
    c.add(field(e, { type: "time", step: 1 }, (e) => e.value, (v) => (v.length === 5 ? v + ":00" : v)));
  },
  datetime(e, c) {
    c.add(field(e, { type: "datetime-local", step: 1 }, (e) => e.value.replace(" ", "T"),
      (v) => (v.length === 16 ? v + ":00" : v).replace("T", " ")));
  },
  climate(e, c) {
    const now = h("p", { class: "reading" });
    c.body.append(now);
    c.parts.push({
      update() {
        now.hidden = e.current_temperature == null;
        now.textContent = deg(e, e.current_temperature);
      },
    });
    c.status = () => title(e.action || e.mode || e.state);
    for (const [k, n] of [["target_temperature", "Target"], ["target_temperature_low", "Low"], ["target_temperature_high", "High"]])
      c.add(slider(e, n, {
        get: (e) => e[k], min: (e) => e.min_temp, max: (e) => e.max_temp, step: (e) => e.step || 0.5,
        fmt: (v) => +v.toFixed(1) + "°", set: (v) => send(e, "set", { [k]: v }),
      }));
    c.add(dropdown(e, "Mode", (e) => e.modes, (e) => e.mode ?? e.state, (v) => send(e, "set", { mode: v })));
    c.add(dropdown(e, "Fan", (e) => [...(e.fan_modes || []), ...(e.custom_fan_modes || [])],
      (e) => e.custom_fan_mode || e.fan_mode, (v) => send(e, "set", { fan_mode: v })));
    c.add(dropdown(e, "Swing", (e) => e.swing_modes, (e) => e.swing_mode, (v) => send(e, "set", { swing_mode: v })));
    c.add(dropdown(e, "Preset", (e) => [...(e.presets || []), ...(e.custom_presets || [])],
      (e) => e.custom_preset || e.preset, (v) => send(e, "set", { preset: v })));
  },
  alarm_control_panel(e, c) {
    c.status = () => title(e.state);
    const code = h("input", { type: "password", inputmode: "numeric", autocomplete: "off", "aria-label": "Code", placeholder: "Code, if needed" });
    const go = (act) => { send(e, act, code.value ? { code: code.value } : null); code.value = ""; };
    c.body.append(h("div", { class: "field" }, code), h("div", { class: "actions" },
      ...[["Disarm", "disarm"], ["Arm home", "arm_home"], ["Arm away", "arm_away"]].map(([t, a]) =>
        h("button", { type: "button", onclick: () => go(a) }, t))));
  },
  update(e, c) {
    c.status = () => (/AVAILABLE/i.test(e.state) && !/NO/i.test(e.state) ? `Version ${e.value} is ready` : title(e.state));
    c.add(actions(e, [["Install", "install"]]));
  },
};
kinds.valve = kinds.cover;
kinds.water_heater = kinds.climate;

function makeCard(e) {
  const name = h("h3"), status = h("p", { class: "status" });
  const head = h("div", { class: "head" }, h("div", null, name, status));
  const c = {
    parts: [],
    body: h("div", { class: "body" }),
    side: (p) => { head.append(p.el); c.parts.push(p); },
    add: (p) => { c.body.append(p.el); c.parts.push(p); },
  };
  c.el = h("article", { class: "card" }, head, c.body);
  (kinds[e.domain] || kinds.text_sensor)(e, c);
  c.update = () => {
    name.textContent = label(e);
    status.textContent = c.status ? c.status() : "";
    status.hidden = !c.status;
    c.el.classList.toggle("lit", !!c.lit?.());
    c.parts.forEach((p) => p.update());
  };
  return c;
}

// Diagnostic entities are one-line rows.
function makeRow(e) {
  const k = h("dt"), v = h("dd");
  const el = h("div", { class: "row" }, k, v);
  return {
    el,
    update() {
      k.textContent = label(e);
      const t = e.domain === "sensor" ? sensorText(e)?.join(" ").trim() : e.domain === "binary_sensor" ? (on(e) ? "On" : "Off") : e.state;
      v.textContent = t || "No reading";
      // wifi_info reports five address slots. The empty and repeated ones are hidden.
      const slot = /IP Address \d$/.test(e.name);
      el.hidden = slot && (!e.state || [...entities.values()].some((o) =>
        o.e !== e && o.e.state === e.state && /IP Address( \d)?$/.test(o.e.name) && o.e.name < e.name));
    },
  };
}

// ---------- layout ----------

// Each section is an XP window whose minimize button folds it to its title bar.
const folded = new Set();
function win(name, cls, ...kids) {
  const client = h("div", { class: "client" }, ...kids);
  const min = h("button", { type: "button", class: "min" });
  const show = () => {
    client.hidden = folded.has(name);
    min.setAttribute("aria-expanded", !client.hidden);
    min.setAttribute("aria-label", (client.hidden ? "Restore " : "Minimize ") + name);
  };
  min.onclick = () => { folded.has(name) ? folded.delete(name) : folded.add(name); show(); };
  show();
  return h("section", { class: "win " + cls }, h("div", { class: "titlebar" }, h("h2", null, name), min), client);
}

const device = { title: document.title || location.hostname, comment: "" };
let uptimeAt = 0;

const ui = {
  name: h("h1"),
  sub: h("p", { class: "sub" }),
  link: h("p", { class: "link", role: "status" }, "Connecting"),
  up: h("p", { class: "up" }),
  main: h("div", { class: "groups" }),
  buttons: h("div", { class: "actions" }),
  rows: h("dl"),
  log: h("ol", { tabindex: "0", "aria-label": "Device log" }),
  toast: h("div", { class: "toast", role: "status", hidden: "" }),
};
ui.device = win("Device", "", ui.rows, ui.buttons);
ui.device.hidden = true;
ui.logPanel = win("Log", "log", ui.log, h("div", { class: "actions" },
  h("button", { type: "button", onclick: () => ui.log.replaceChildren() }, "Clear log")));
app.replaceChildren(
  h("header", null, h("div", null, ui.name, ui.sub), h("div", { class: "conn" }, ui.link, ui.up)),
  h("main", null, ui.main, h("aside", null, ui.device, ui.logPanel)),
  ui.toast);

function heading() {
  // Short comments are room names ("Living Room") and make the better heading.
  const room = device.comment && device.comment !== device.title && device.comment.length <= 24;
  ui.name.textContent = room ? device.comment : device.title;
  ui.sub.textContent = room ? device.title : device.comment === device.title ? "" : device.comment;
  document.title = ui.name.textContent;
}

const CONTROLS = "light switch fan cover valve lock climate water_heater alarm_control_panel number select text date time datetime update button".split(" ");
const IGNORED = ["infrared", "radio_frequency", "event"];

function groupOf(e) {
  if (e.sorting_group) return e.sorting_group;
  if (e.entity_category === 1) return "Settings";
  return CONTROLS.includes(e.domain) ? "Controls" : "Readings";
}

// Sorts all entities into windows. The short delay groups the burst of entities sent on
// connection into one redraw.
let layoutQueued = false;
function layout() {
  if (layoutQueued) return;
  layoutQueued = true;
  setTimeout(() => {
    layoutQueued = false;
    findPrefix();
    const groups = new Map([["Readings", []], ["Controls", []]]);
    const rank = (e) => e.sorting_weight ?? 50;
    const list = [...entities.values()].sort((a, b) => rank(a.e) - rank(b.e));
    const rows = [], buttons = [];
    for (const x of list) {
      const { e } = x;
      if (x.place === "row") rows.push(x.view.el);
      else if (x.place === "button") buttons.push(x.view.el);
      else {
        const g = groupOf(e);
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(x);
      }
      x.update();
    }
    ui.main.replaceChildren(...(cam ? [cam] : []), ...[...groups].filter(([, l]) => l.length).map(([g, l]) => {
      const bare = l.filter((x) => x.e.domain === "button");
      return win(g, "",
        h("div", { class: "cards" }, ...l.filter((x) => x.e.domain !== "button").map((x) => x.view.el)),
        bare.length ? h("div", { class: "actions" }, ...bare.map((x) => x.view.el)) : null);
    }));
    ui.rows.replaceChildren(...rows);
    ui.buttons.replaceChildren(...buttons);
    ui.device.hidden = !rows.length && !buttons.length;
  }, 60);
}

// The first message for an entity has the full description. Later ones are shorter.
function onState(d) {
  if (!d.id) return;
  let x = entities.get(d.id);
  if (!x) {
    if (!d.domain || IGNORED.includes(d.domain)) return; // wait for the full description
    const e = { ...d };
    const sys = !d.sorting_group && d.entity_category > 0;
    const place = d.domain === "button" ? (sys ? "button" : "card")
      : sys && /sensor$/.test(d.domain) ? "row" : "card";
    const view = d.domain === "button" ? pressButton(e) : place === "row" ? makeRow(e) : makeCard(e);
    x = { e, place, view, update: () => view.update() };
    entities.set(d.id, x);
    layout();
  } else {
    // Color mode decides which of these are sent, so old values are removed.
    if (d.id.startsWith("light/")) for (const k of ["brightness", "color", "color_temp"]) delete x.e[k];
    if (x.e.domain === "climate" || x.e.domain === "water_heater")
      for (const k of ["preset", "custom_preset", "fan_mode", "custom_fan_mode"]) delete x.e[k];
    Object.assign(x.e, d);
  }
  x.view.spark?.push();
  x.update();
}

// ---------- camera ----------

// Devices with esp32_camera_web_server have a snapshot on :8081 and a stream on :8080.
let cam = null;
(function camera() {
  if (location.protocol !== "http:") return;
  const at = (port) => `http://${location.hostname}:${port}/`;
  const shot = () => at(8081) + "?t=" + Date.now();
  const img = h("img", { alt: "Camera view" });
  const live = h("button", { type: "button", "aria-pressed": "false" }, "Live video");
  const again = h("button", { type: "button" }, "New snapshot");
  let streaming = false;
  const show = (s) => {
    streaming = s;
    live.setAttribute("aria-pressed", s);
    live.textContent = s ? "Stop video" : "Live video";
    again.hidden = s;
    img.src = s ? at(8080) : shot();
  };
  live.onclick = () => show(!streaming);
  again.onclick = () => show(false);
  img.onload = () => {
    if (cam) return;
    cam = win("Camera", "camera", img, h("div", { class: "actions" }, live, again));
    layout();
  };
  img.onerror = () => {
    if (!cam) return;
    if (streaming) show(false);
    toast("The camera didn't send a picture. Another viewer may be using it.");
  };
  img.src = shot();
})();

// ---------- log ----------

// Removes the terminal color codes and splits "[W][dht:154]: text" into level, source and text.
function onLog(text) {
  const atEnd = ui.log.scrollHeight - ui.log.scrollTop - ui.log.clientHeight < 40;
  for (const raw of text.split("\n")) {
    const s = raw.replace(/\x1b?\[[\d;]*m/g, "");
    if (!s.trim()) continue;
    const m = s.match(/^\[([A-Z]+)\]\[([^\]]+?)(?::\d+)?\]:?\s*(.*)$/);
    ui.log.append(h("li", { class: m ? "l-" + m[1] : null },
      h("time", null, new Date().toLocaleTimeString([], { hour12: false })),
      m ? h("b", null, m[2]) : null, h("span", null, m ? m[3] : s)));
  }
  while (ui.log.childElementCount > MAX_LOG) ui.log.firstChild.remove();
  if (atEnd) ui.log.scrollTop = ui.log.scrollHeight;
}

// ---------- connection ----------

let source, lastEvent = 0;
function status(ok) {
  ui.link.textContent = ok ? "Connected" : "Reconnecting";
  app.classList.toggle("offline", !ok);
}
function connect() {
  source?.close();
  lastEvent = Date.now();
  const s = (source = new EventSource("/events"));
  const listen = (type, fn) => s.addEventListener(type, (ev) => {
    lastEvent = Date.now();
    status(true);
    if (ev.data) fn(ev.data);
  });
  listen("ping", (t) => {
    const d = JSON.parse(t);
    if (d.uptime != null) uptimeAt = Date.now() - d.uptime * 1000;
    if (d.title) {
      device.title = d.title;
      device.comment = d.comment || "";
      ui.logPanel.hidden = d.log === false;
      heading();
      layout();
    }
  });
  listen("state", (t) => onState(JSON.parse(t)));
  listen("log", onLog);
  // The device asks browsers to wait 30 s before retrying. Closing the connection and moving
  // lastEvent back makes the timer below reconnect after about 3 s instead.
  s.onerror = () => {
    if (s !== source) return;
    s.close();
    status(false);
    lastEvent = Date.now() - 22000;
  };
}
setInterval(() => {
  if (uptimeAt) ui.up.textContent = "Up " + duration((Date.now() - uptimeAt) / 1000);
  // Pings arrive every 10 s, so a long silence means the link is gone.
  if (Date.now() - lastEvent > 25000) { status(false); connect(); }
}, 1000);

heading();
connect();
