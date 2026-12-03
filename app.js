import { SCRIPT_URL, POLL_MS } from "./config.js";

// ───────── API helper (Google Apps Script web app) ─────────
let adminPassword = sessionStorage.getItem("adminPassword") || "";

async function api(action, data = {}) {
  const res = await fetch(SCRIPT_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" }, // avoids a CORS preflight
    body: JSON.stringify({ action, password: adminPassword, ...data }),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error);
  return json;
}

// ───────── Settings ─────────
const BATTERY_CELLS = 3;            // 3S pack
const BATTERY_STALE_MS = 3 * 60 * 1000; // no reading for 3 min -> show as unknown
const PAGE_SIZE = 25;               // records shown before "Show more"
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// ───────── Elements ─────────
const $ = (id) => document.getElementById(id);
const loginScreen = $("login-screen");
const appScreen = $("app-screen");
const loginForm = $("login-form");
const loginError = $("login-error");
const signoutBtn = $("signout-btn");
const unlockBtn = $("unlock-btn");
const statusPill = $("device-status");
const statusText = $("device-status-text");
const lastSeenEl = $("last-seen");
const batteryEl = $("battery");
const battFill = $("batt-fill");
const battText = $("batt-text");
const recordsBody = $("records-body");
const recordsEmpty = $("records-empty");
const recordsCount = $("records-count");
const recordsMore = $("records-more");
const slotBanner = $("slot-banner");
const slotBannerText = $("slot-banner-text");
const slotClear = $("slot-clear");
const tagsList = $("tags-list");
const unknownList = $("unknown-list");
const addTagForm = $("add-tag-form");
const lightbox = $("lightbox");
const lightboxImg = $("lightbox-img");
const kpiRow = $("kpi-row");
const insightsList = $("insights-list");
const filterStart = $("filter-start");
const filterEnd = $("filter-end");
const filterUser = $("filter-user");
const filterReset = $("filter-reset");
const directionChips = document.querySelectorAll("#filter-direction-chips .chip");
const resultChips = document.querySelectorAll("#filter-result-chips .chip");
const calNav = $("cal-nav");
const calBody = $("cal-body");
const tip = $("tip");

// ───────── State ─────────
let tagsCache = {};   // uid -> {name, active}
let liveLogs = [];    // newest 100 records (from the poll)
let rangeLogs = [];   // records fetched for a date range / calendar slot
let totalLogs = 0;
let filters = { start: "", end: "", direction: "All", result: "All", user: "All" };
let slot = null;      // {day: "2026-12-01", hour: 5} when opened from the calendar
let shown = PAGE_SIZE;

// ───────── Small DOM helper (text is always set with textContent, never as HTML) ─────────
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) el.setAttribute(k, v === true ? "" : v);
  }
  kids.flat().forEach((c) => c !== null && c !== undefined && el.append(c));
  return el;
}

// ───────── Auth (shared admin password) ─────────
loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  adminPassword = $("password").value;
  try {
    await api("login");
    sessionStorage.setItem("adminPassword", adminPassword);
    showApp();
  } catch (err) {
    console.error(err);
    adminPassword = "";
    loginError.textContent = "Sign-in failed — check your password and SCRIPT_URL.";
    loginError.hidden = false;
  }
});

signoutBtn.addEventListener("click", () => {
  sessionStorage.removeItem("adminPassword");
  adminPassword = "";
  showLogin();
});

function showApp() {
  loginScreen.hidden = true;
  appScreen.hidden = false;
  startPolling();
}

function showLogin() {
  loginScreen.hidden = false;
  appScreen.hidden = true;
  stopPolling();
}

if (adminPassword) api("login").then(showApp).catch(showLogin);

// ───────── Polling ─────────
let pollTimer = null;
let lastSig = "";
let busy = false;

function startPolling() {
  lastSig = "";
  refresh();
  pollTimer = setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
}

function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
}

async function refresh() {
  if (busy) return;            // never stack requests if the network is slow
  busy = true;
  try {
    const data = await api("getData");
    renderStatus(data.status);
    const sig = JSON.stringify([data.logs, data.tags, data.total]);
    if (sig === lastSig) return; // nothing changed, skip re-render
    lastSig = sig;
    tagsCache = data.tags;
    liveLogs = data.logs;
    const totalChanged = data.total !== totalLogs;
    totalLogs = data.total;
    renderTags();
    populateUserFilter();
    renderUnknownTags(liveLogs); // enrollment task — always the newest records, not filtered
    if (usingRange()) await loadRange(); else renderRecordsSection();
    if (totalChanged) loadCounts();
  } catch (err) {
    console.error(err);
  } finally {
    busy = false;
  }
}

// ───────── Status + battery ─────────
function renderStatus(status) {
  const lastSeenMs = status && status.lastSeen ? status.lastSeen : 0;
  const isOnline = lastSeenMs > 0 && Date.now() - lastSeenMs < 2 * 60 * 1000;
  statusPill.classList.toggle("online", isOnline);
  statusPill.classList.toggle("offline", !isOnline);
  statusText.textContent = isOnline ? "Online" : "Offline";
  lastSeenEl.textContent = lastSeenMs
    ? `last seen ${new Date(lastSeenMs).toLocaleTimeString()}`
    : "never connected";
  renderBattery(status && status.battery, isOnline);
}

// Li-ion cell voltage -> state of charge (resting voltage, linear between points)
const SOC = [[3.30, 0], [3.50, 5], [3.61, 10], [3.69, 15], [3.73, 20], [3.77, 30], [3.80, 40], [3.84, 50],
             [3.87, 60], [3.91, 65], [3.95, 70], [3.98, 75], [4.02, 80], [4.08, 85], [4.11, 90], [4.15, 95], [4.20, 100]];
function batteryPercent(packVolts) {
  const cell = packVolts / BATTERY_CELLS;
  if (cell <= SOC[0][0]) return 0;
  if (cell >= SOC[SOC.length - 1][0]) return 100;
  for (let i = 1; i < SOC.length; i++) {
    if (cell <= SOC[i][0]) {
      const [v0, p0] = SOC[i - 1], [v1, p1] = SOC[i];
      return Math.round(p0 + ((cell - v0) / (v1 - v0)) * (p1 - p0));
    }
  }
  return 100;
}

function renderBattery(b, deviceOnline) {
  batteryEl.classList.remove("good", "low", "critical", "unknown");
  const fresh = b && b.v && Date.now() - b.t < BATTERY_STALE_MS;
  if (!fresh) {
    batteryEl.classList.add("unknown");
    battFill.style.width = "0%";
    battText.textContent = b && b.v ? "Battery — no recent reading" : "Battery — no data";
    batteryEl.title = "The door controller reports the battery voltage every ~45 seconds.";
    return;
  }
  const pct = batteryPercent(b.v);
  batteryEl.classList.add(pct >= 50 ? "good" : pct >= 20 ? "low" : "critical");
  battFill.style.width = Math.max(pct, 4) + "%";
  battText.textContent = `Battery ${pct}% · ${b.v.toFixed(1)} V`;
  batteryEl.title = `3S pack: ${b.v.toFixed(2)} V (${(b.v / BATTERY_CELLS).toFixed(2)} V per cell). Updated ${new Date(b.t).toLocaleTimeString()}.`;
}

// ───────── Photos (loaded only when their row scrolls into view, 3 at a time) ─────────
// The camera sensor sends landscape photos (1280x1024) and the cameras are mounted on their side,
// so each photo is turned here before it is shown. Clockwise degrees per reader; change them if you
// ever remount a camera (0 = leave as is).
const PHOTO_TURN = { entry: 90, exit: 270 };

function turnImage(dataUrl, deg) {
  return new Promise((resolve) => {
    if (!deg) return resolve(dataUrl);
    const img = new Image();
    img.onload = () => {
      // already upright (portrait) -> nothing to do, so a photo is never turned twice
      if (deg % 180 !== 0 && img.naturalHeight > img.naturalWidth) return resolve(dataUrl);
      const swap = deg % 180 !== 0;
      const c = document.createElement("canvas");
      c.width = swap ? img.naturalHeight : img.naturalWidth;
      c.height = swap ? img.naturalWidth : img.naturalHeight;
      const ctx = c.getContext("2d");
      ctx.translate(c.width / 2, c.height / 2);
      ctx.rotate((deg * Math.PI) / 180);
      ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
      resolve(c.toDataURL("image/jpeg", 0.9));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

const photoCache = {}; // photoId -> Promise<dataUrl> (already turned upright)
function loadPhoto(id, deg) {
  if (!photoCache[id]) {
    photoCache[id] = api("getPhoto", { id })
      .then((r) => turnImage("data:image/jpeg;base64," + r.base64, deg))
      .catch(() => { delete photoCache[id]; return ""; });
  }
  return photoCache[id];
}

const photoQueue = [];
let photoActive = 0;
function pumpPhotos() {
  while (photoActive < 3 && photoQueue.length) {
    const img = photoQueue.shift();
    if (!img.isConnected) continue;
    photoActive++;
    loadPhoto(img.dataset.photo, Number(img.dataset.turn) || 0)
      .then((src) => {
        if (src) { img.src = src; img.classList.remove("loading"); }
        else img.classList.add("failed");
      })
      .finally(() => { photoActive--; pumpPhotos(); });
  }
}
const photoObserver = "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (!en.isIntersecting) return;
        photoObserver.unobserve(en.target);
        photoQueue.push(en.target);
      });
      pumpPhotos();
    }, { rootMargin: "300px" })
  : null;

// ───────── Filters ─────────
function populateUserFilter() {
  const current = filterUser.value;
  const uids = Object.keys(tagsCache);
  filterUser.innerHTML = "";
  filterUser.append(h("option", { value: "All", text: "All" }));
  uids.forEach((uid) => filterUser.append(h("option", { value: uid, text: tagsCache[uid].name || uid })));
  if (uids.includes(current)) filterUser.value = current;
}

const usingRange = () => !!(slot || filters.start || filters.end);

function setupFilterListeners() {
  filterStart.addEventListener("change", () => { filters.start = filterStart.value; slot = null; dateFilterChanged(); });
  filterEnd.addEventListener("change", () => { filters.end = filterEnd.value; slot = null; dateFilterChanged(); });
  filterUser.addEventListener("change", () => { filters.user = filterUser.value; shown = PAGE_SIZE; renderRecordsSection(); });

  directionChips.forEach((chip) => chip.addEventListener("click", () => {
    directionChips.forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    filters.direction = chip.dataset.value;
    shown = PAGE_SIZE;
    renderRecordsSection();
  }));
  resultChips.forEach((chip) => chip.addEventListener("click", () => {
    resultChips.forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    filters.result = chip.dataset.value;
    shown = PAGE_SIZE;
    renderRecordsSection();
  }));

  filterReset.addEventListener("click", () => {
    filters = { start: "", end: "", direction: "All", result: "All", user: "All" };
    slot = null;
    filterStart.value = "";
    filterEnd.value = "";
    filterUser.value = "All";
    directionChips.forEach((c) => c.classList.toggle("active", c.dataset.value === "All"));
    resultChips.forEach((c) => c.classList.toggle("active", c.dataset.value === "All"));
    dateFilterChanged();
  });

  slotClear.addEventListener("click", () => { slot = null; dateFilterChanged(); });
  recordsMore.addEventListener("click", () => { shown += PAGE_SIZE; renderRecordsSection(); });
}

async function dateFilterChanged() {
  shown = PAGE_SIZE;
  if (usingRange()) await loadRange(); else renderRecordsSection();
}

// Records for a date range or one calendar hour come from the server (the poll only holds the newest 100).
async function loadRange() {
  try {
    let r;
    if (slot) r = await api("getRange", { from: slot.day, to: slot.day, hour: slot.hour });
    else r = await api("getRange", { from: filters.start || "2000-01-01", to: filters.end || "2100-12-31" });
    rangeLogs = r.logs;
  } catch (err) {
    console.error(err);
    rangeLogs = [];
  }
  renderRecordsSection();
}

function getFilteredLogs() {
  const base = usingRange() ? rangeLogs : liveLogs;
  return base.filter((e) => {
    if (filters.direction !== "All" && e.reader !== filters.direction) return false;
    if (filters.result !== "All" && e.result !== filters.result) return false;
    if (filters.user !== "All" && e.uid !== filters.user) return false;
    return true;
  });
}

function renderRecordsSection() {
  const filtered = getFilteredLogs();
  renderSlotBanner(filtered);
  renderRecords(filtered);
  renderKPIs(filtered);
  renderInsights(filtered);
}

function renderSlotBanner(filtered) {
  if (!slot) { slotBanner.hidden = true; return; }
  const [y, m, d] = slot.day.split("-").map(Number);
  const n = filtered.length;
  slotBannerText.textContent =
    `${MONTHS[m - 1]} ${d}, ${y} · ${fmtHour(slot.hour)} – ${fmtHour(slot.hour + 1)} · ${n} event log${n === 1 ? "" : "s"}`;
  slotBanner.hidden = false;
}

// ───────── Render: records table ─────────
const fmtHour = (hr) => {
  const hh = ((hr % 24) + 24) % 24;
  return `${hh % 12 || 12}:00 ${hh < 12 ? "AM" : "PM"}`;
};

function renderRecords(entries) {
  recordsBody.replaceChildren();
  recordsEmpty.hidden = entries.length > 0;
  const visible = entries.slice(0, shown);

  visible.forEach((e) => {
    const tag = tagsCache[e.uid];
    const granted = e.result === "granted";
    const isEntry = e.reader === "entry";
    const isExit = e.reader === "exit";

    // image
    let imgCell;
    if (e.photoId) {
      const img = h("img", { class: "rec-thumb loading", alt: "snapshot", "data-photo": e.photoId, "data-turn": PHOTO_TURN[e.reader] || 0 });
      img.addEventListener("click", () => img.src && openLightbox(img.src));
      if (photoObserver) photoObserver.observe(img); else { photoQueue.push(img); pumpPhotos(); }
      imgCell = img;
    } else {
      imgCell = h("span", { class: "rec-nophoto", text: "No photo" });
    }

    // access button
    let accessCell;
    if (tag) {
      accessCell = h("button", {
        class: `btn btn-small ${tag.active === false ? "btn-enable" : "btn-disable"}`,
        text: tag.active === false ? "Enable access" : "Disable access",
        onclick: () => setTagActive(e.uid, tag.active === false),
      });
    } else {
      accessCell = h("button", {
        class: "btn btn-small btn-enable",
        text: "Name & enable",
        onclick: () => {
          const name = prompt("Name for this tag:", "");
          if (name) tagAction("setTag", { uid: e.uid, name, active: true });
        },
      });
    }

    recordsBody.append(
      h("tr", { class: granted ? "granted" : "denied" },
        h("td", { class: "rec-name", text: tag ? (tag.name || "(unnamed)") : "Unrecognized tag" }),
        h("td", { class: "rec-uid", text: e.uid }),
        h("td", {}, h("span", { class: `badge ${granted ? "granted" : "denied"}`, text: granted ? "Granted" : "Denied" })),
        h("td", {}, imgCell),
        h("td", { class: "rec-time", text: isEntry ? e.time : "—" }),
        h("td", { class: "rec-time", text: isExit ? e.time : "—" }),
        h("td", { class: "rec-date", text: e.date }),
        h("td", {}, accessCell)
      )
    );
  });

  const total = entries.length;
  recordsCount.textContent = total ? `Showing ${visible.length} of ${total} record${total === 1 ? "" : "s"}` : "";
  recordsMore.hidden = total <= shown;
}

function openLightbox(dataUrl) {
  lightboxImg.src = dataUrl;
  lightbox.hidden = false;
}
lightbox.addEventListener("click", () => (lightbox.hidden = true));

// ───────── Render: KPI row ─────────
function renderKPIs(filtered) {
  const total = filtered.length;
  const grantedCount = filtered.filter((e) => e.result === "granted").length;
  const deniedCount = total - grantedCount;
  const entryCount = filtered.filter((e) => e.reader === "entry").length;
  const exitCount = filtered.filter((e) => e.reader === "exit").length;
  const rate = total > 0 ? Math.round((grantedCount / total) * 100) : 0;

  let rangeLabel = "—";
  if (total > 0) {
    const dates = filtered.map((e) => e.date);
    const newest = dates[0], oldest = dates[dates.length - 1];
    rangeLabel = newest === oldest ? newest : `${oldest} – ${newest}`;
  }

  const tiles = [
    { label: "Total events", value: total, sub: `${entryCount} entries · ${exitCount} exits` },
    { label: "Granted rate", value: `${rate}%`, sub: `${grantedCount} of ${total}` },
    { label: "Unauthorized attempts", value: deniedCount, sub: "denied or unrecognized tag" },
    { label: "Date range", value: rangeLabel, sub: `${total} events shown` },
  ];

  kpiRow.replaceChildren(...tiles.map((t) =>
    h("div", { class: "kpi-tile" },
      h("div", { class: "kpi-label", text: t.label }),
      h("div", { class: "kpi-value", text: String(t.value) }),
      h("div", { class: "kpi-sub", text: t.sub }))
  ));
}

// ───────── Render: insights ─────────
function renderInsights(filtered) {
  if (filtered.length === 0) {
    insightsList.replaceChildren(h("div", { class: "insight-line", text: "Not enough activity yet to generate insights." }));
    return;
  }

  const lines = [];
  const total = filtered.length;
  const grantedCount = filtered.filter((e) => e.result === "granted").length;
  const deniedCount = total - grantedCount;
  lines.push(`${Math.round((grantedCount / total) * 100)}% of scans in this view were granted (${grantedCount} of ${total}).`);
  if (deniedCount > 0) lines.push(`${deniedCount} unauthorized attempt${deniedCount === 1 ? "" : "s"} in this view.`);

  const hourCounts = {};
  filtered.forEach((e) => { if (e.hour === undefined) e.hour = Number(String(e.time).split(":")[0]) % 12 + (/PM/.test(e.time) ? 12 : 0); hourCounts[e.hour] = (hourCounts[e.hour] || 0) + 1; });
  const peakHour = Object.keys(hourCounts).sort((a, b) => hourCounts[b] - hourCounts[a])[0];
  if (peakHour !== undefined) lines.push(`Busiest hour is around ${fmtHour(Number(peakHour)).replace(":00", "")} (${hourCounts[peakHour]} scans).`);

  const tagCounts = {};
  filtered.forEach((e) => { tagCounts[e.uid] = (tagCounts[e.uid] || 0) + 1; });
  const topUid = Object.keys(tagCounts).sort((a, b) => tagCounts[b] - tagCounts[a])[0];
  if (topUid) lines.push(`Most active tag: ${tagsCache[topUid]?.name || topUid} (${tagCounts[topUid]} scans).`);

  insightsList.replaceChildren(...lines.map((l) => h("div", { class: "insight-line", text: l })));
}

// ───────── Tags (no delete: records and tags can never be removed from here) ─────────
async function tagAction(action, data) {
  try {
    await api(action, data);
  } catch (err) {
    alert("Could not save: " + err.message);
  }
  lastSig = "";
  refresh();
}

// Flip the button right away, then confirm with the server (reverts if it fails).
async function setTagActive(uid, active) {
  const tag = tagsCache[uid];
  if (!tag) return;
  const before = tag.active;
  tag.active = active;
  renderTags();
  renderRecordsSection();
  try {
    await api("setTag", { uid, active });
  } catch (err) {
    tag.active = before;
    renderTags();
    renderRecordsSection();
    alert("Could not save: " + err.message);
  }
  lastSig = "";
  refresh();
}

function renderTags() {
  const uids = Object.keys(tagsCache);
  if (uids.length === 0) {
    tagsList.replaceChildren(h("p", { class: "empty-state", text: "No tags yet." }));
    return;
  }
  tagsList.replaceChildren(...uids.map((uid) => {
    const tag = tagsCache[uid];
    const inactive = tag.active === false;
    return h("div", { class: `tag-row ${inactive ? "inactive" : ""}` },
      h("div", { class: "tag-info" },
        h("div", { class: "tag-name", text: tag.name || "(unnamed)" }),
        h("div", { class: "tag-uid", text: uid })),
      h("div", { class: "tag-actions" },
        h("button", {
          class: `btn btn-small ${inactive ? "btn-enable" : "btn-disable"}`,
          text: inactive ? "Enable access" : "Disable access",
          onclick: () => setTagActive(uid, inactive),
        }),
        h("button", {
          class: "icon-btn",
          text: "Rename",
          onclick: () => {
            const newName = prompt("New name for this tag:", tag.name || "");
            if (newName) tagAction("setTag", { uid, name: newName });
          },
        })));
  }));
}

function renderUnknownTags(entries) {
  const seen = new Set();
  const unknowns = [];
  entries.forEach((e) => {
    if (e.result === "denied" && !tagsCache[e.uid] && !seen.has(e.uid)) {
      seen.add(e.uid);
      unknowns.push(e.uid);
    }
  });

  if (unknowns.length === 0) {
    unknownList.replaceChildren(h("p", { class: "empty-state", text: "None right now." }));
    return;
  }
  unknownList.replaceChildren(...unknowns.map((uid) =>
    h("div", { class: "tag-row" },
      h("div", { class: "tag-info" }, h("div", { class: "tag-uid", text: uid })),
      h("div", { class: "tag-actions" },
        h("button", {
          class: "icon-btn",
          text: "Name & add",
          onclick: () => {
            const name = prompt("Name for this tag:", "");
            if (name) tagAction("setTag", { uid, name, active: true });
          },
        })))
  ));
}

addTagForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const uidInput = $("new-tag-uid");
  const nameInput = $("new-tag-name");
  const uid = uidInput.value.trim().toUpperCase();
  const name = nameInput.value.trim();
  if (!uid || !name) return;
  tagAction("setTag", { uid, name, active: true }).then(() => {
    uidInput.value = "";
    nameInput.value = "";
  });
});

// ───────── Unlock now ─────────
unlockBtn.addEventListener("click", async () => {
  unlockBtn.disabled = true;
  const original = unlockBtn.textContent;
  unlockBtn.textContent = "Sending…";
  try {
    await api("unlock");
    unlockBtn.textContent = "Sent ✓";
  } catch (err) {
    unlockBtn.textContent = "Failed — retry";
  }
  setTimeout(() => {
    unlockBtn.textContent = original;
    unlockBtn.disabled = false;
  }, 2500);
});

// ═════════════════════════════════════════════════════════════
// Access activity calendar:  year -> months -> weeks -> hours
// ═════════════════════════════════════════════════════════════
const now0 = new Date();
let cal = { year: now0.getFullYear(), month: null, week: null, days: {} };
let calCountsFor = 0;

async function loadCounts() {
  const year = cal.year;
  try {
    const r = await api("getCounts", { year });
    if (r.year === cal.year) { cal.days = r.days; renderCalendar(); }
  } catch (err) {
    console.error(err);
  }
}

const dayKey = (y, m, d) => `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const sum = (arr) => arr.reduce((a, b) => a + b, 0);
const daysIn = (y, m) => new Date(y, m + 1, 0).getDate();

function monthTotal(y, m) {
  let t = 0;
  for (let d = 1; d <= daysIn(y, m); d++) { const a = cal.days[dayKey(y, m, d)]; if (a) t += sum(a); }
  return t;
}

// Sunday-to-Saturday weeks clipped to the month: [{start, end}, ...] (day numbers)
function weeksOf(y, m) {
  const weeks = [];
  const n = daysIn(y, m);
  let start = 1;
  for (let d = 1; d <= n; d++) {
    const dow = new Date(y, m, d).getDay();
    if (dow === 6 || d === n) { weeks.push({ start, end: d }); start = d + 1; }
  }
  return weeks;
}

function weekTotal(y, m, w) {
  let t = 0;
  for (let d = w.start; d <= w.end; d++) { const a = cal.days[dayKey(y, m, d)]; if (a) t += sum(a); }
  return t;
}

const shade = (count, max) => (count === 0 ? "" : `rgba(199, 154, 86, ${(0.18 + (count / Math.max(max, 1)) * 0.72).toFixed(2)})`);
const plural = (n) => `${n} event log${n === 1 ? "" : "s"}`;

function showTip(evt, lines) {
  tip.replaceChildren(...lines.map((l, i) => h("div", { class: i === 0 ? "tip-title" : "tip-line", text: l })));
  tip.hidden = false;
  moveTip(evt);
}
function moveTip(evt) {
  const pad = 14;
  const w = tip.offsetWidth, hgt = tip.offsetHeight;
  let x = evt.clientX + pad, y = evt.clientY + pad;
  if (x + w > window.innerWidth - 8) x = evt.clientX - w - pad;
  if (y + hgt > window.innerHeight - 8) y = evt.clientY - hgt - pad;
  tip.style.left = x + "px";
  tip.style.top = y + "px";
}
const hideTip = () => { tip.hidden = true; };
function hover(el, linesFn) {
  el.addEventListener("mouseenter", (e) => showTip(e, linesFn()));
  el.addEventListener("mousemove", moveTip);
  el.addEventListener("mouseleave", hideTip);
}

function renderCalendar() {
  hideTip();
  renderCalNav();
  if (cal.month === null) renderMonths();
  else if (cal.week === null) renderWeeks();
  else renderHours();
}

function renderCalNav() {
  const crumbs = [];
  const yearBox = h("div", { class: "cal-year" },
    h("button", { class: "icon-btn", text: "‹", "aria-label": "Previous year", onclick: () => changeYear(-1) }),
    h("button", { class: `crumb ${cal.month === null ? "current" : ""}`, text: String(cal.year), onclick: () => { cal.month = null; cal.week = null; renderCalendar(); } }),
    h("button", { class: "icon-btn", text: "›", "aria-label": "Next year", onclick: () => changeYear(1) }));
  crumbs.push(yearBox);
  if (cal.month !== null) {
    crumbs.push(h("span", { class: "crumb-sep", text: "›" }));
    crumbs.push(h("button", { class: `crumb ${cal.week === null ? "current" : ""}`, text: MONTHS[cal.month], onclick: () => { cal.week = null; renderCalendar(); } }));
  }
  if (cal.week !== null) {
    const w = weeksOf(cal.year, cal.month)[cal.week];
    crumbs.push(h("span", { class: "crumb-sep", text: "›" }));
    crumbs.push(h("span", { class: "crumb current", text: `Week ${cal.week + 1} (${MONTHS[cal.month].slice(0, 3)} ${w.start}–${w.end})` }));
  }
  if (cal.month !== null) {
    crumbs.push(h("button", {
      class: "btn btn-ghost btn-small cal-back",
      text: "← Back",
      onclick: () => { if (cal.week !== null) cal.week = null; else cal.month = null; renderCalendar(); },
    }));
  }
  calNav.replaceChildren(...crumbs);
}

function changeYear(delta) {
  cal.year += delta;
  cal.month = null;
  cal.week = null;
  cal.days = {};
  renderCalendar();
  loadCounts();
}

function renderMonths() {
  const totals = MONTHS.map((_, m) => monthTotal(cal.year, m));
  const max = Math.max(...totals, 1);
  const curY = now0.getFullYear(), curM = now0.getMonth();
  calBody.className = "cal-body cal-months";
  calBody.replaceChildren(...MONTHS.map((name, m) => {
    const t = totals[m];
    const tile = h("button", { class: `month-tile ${cal.year === curY && m === curM ? "this-month" : ""} ${t / max > 0.5 ? "hot" : ""}`, style: t ? `background:${shade(t, max)}` : "", onclick: () => { cal.month = m; cal.week = null; renderCalendar(); } },
      h("span", { class: "month-name", text: name }),
      h("span", { class: "month-count", text: t ? plural(t) : "no events" }));
    hover(tile, () => [`${name} ${cal.year}`, `Event logs: ${t}`, "Click to see the weeks"]);
    return tile;
  }));
}

function renderWeeks() {
  const weeks = weeksOf(cal.year, cal.month);
  const totals = weeks.map((w) => weekTotal(cal.year, cal.month, w));
  const max = Math.max(...totals, 1);
  calBody.className = "cal-body cal-weeks";
  calBody.replaceChildren(...weeks.map((w, i) => {
    const t = totals[i];
    const row = h("button", { class: "week-row", onclick: () => { cal.week = i; renderCalendar(); } },
      h("span", { class: "week-label", text: `Week ${i + 1}` }),
      h("span", { class: "week-range", text: `${MONTHS[cal.month]} ${w.start}${w.end > w.start ? " – " + w.end : ""}` }),
      h("span", { class: "week-bar" }, h("span", { class: "week-bar-fill", style: `width:${t ? Math.max(4, (t / max) * 100) : 0}%` })),
      h("span", { class: "week-count", text: t ? plural(t) : "no events" }));
    hover(row, () => [`${MONTHS[cal.month]} ${w.start}${w.end > w.start ? "–" + w.end : ""}, ${cal.year}`, `Event logs: ${t}`, "Click to see the hours"]);
    return row;
  }));
}


function renderHours() {
  const w = weeksOf(cal.year, cal.month)[cal.week];
  const rows = [];
  let max = 1;
  for (let d = w.start; d <= w.end; d++) {
    const arr = cal.days[dayKey(cal.year, cal.month, d)] || new Array(24).fill(0);
    max = Math.max(max, ...arr);
    rows.push({ d, arr });
  }
  calBody.className = "cal-body cal-hours";
  const grid = h("div", { class: "hours-grid" });
  grid.append(h("div", { class: "hours-corner" }));
  for (let hr = 0; hr < 24; hr++) {
    // "12 AM", "1 AM" ... "12 PM", "1 PM" ... "11 PM" (number above, AM/PM below so every column stays narrow)
    grid.append(h("div", { class: "hours-head", title: fmtHour(hr) },
      h("span", { class: "hh-num", text: String(hr % 12 || 12) }),
      h("span", { class: "hh-ap", text: hr < 12 ? "AM" : "PM" })));
  }

  rows.forEach(({ d, arr }) => {
    const dow = new Date(cal.year, cal.month, d).getDay();
    grid.append(h("div", { class: "hours-day" }, h("strong", { text: DAYS[dow] }), h("span", { text: `${MONTHS[cal.month].slice(0, 3)} ${d}` })));
    for (let hr = 0; hr < 24; hr++) {
      const count = arr[hr];
      const cell = h("div", { class: `hour-cell ${count ? "has" : ""} ${count / max > 0.5 ? "hot" : ""}`, style: count ? `background:${shade(count, max)}` : "" });
      if (count) cell.textContent = count;
      hover(cell, () => [
        `${MONTHS[cal.month]} ${d}, ${cal.year} (${DAYS_LONG[dow]})`,
        `${fmtHour(hr)} – ${fmtHour(hr + 1)}`,
        `Event logs: ${count}`,
        ...(count ? ["Click to open these records"] : []),
      ]);
      if (count) cell.addEventListener("click", () => openSlot(dayKey(cal.year, cal.month, d), hr));
      grid.append(cell);
    }
  });
  calBody.replaceChildren(grid, h("p", { class: "hint cal-hint", text: "Each square is one hour. Brighter = more events. Hover for details, click a highlighted square to see its records." }));
}

// Jump to the records of one hour
async function openSlot(day, hour) {
  hideTip();
  slot = { day, hour };
  filters.start = "";
  filters.end = "";
  filterStart.value = "";
  filterEnd.value = "";
  shown = PAGE_SIZE;
  await loadRange();
  $("records-panel").scrollIntoView({ behavior: "smooth", block: "start" });
}

// ───────── Start ─────────
setupFilterListeners();
renderCalendar();
loadCounts();
