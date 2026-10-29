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

// ───────── Elements ─────────
const loginScreen = document.getElementById("login-screen");
const appScreen = document.getElementById("app-screen");
const loginForm = document.getElementById("login-form");
const loginError = document.getElementById("login-error");
const signoutBtn = document.getElementById("signout-btn");
const unlockBtn = document.getElementById("unlock-btn");
const statusPill = document.getElementById("device-status");
const statusText = document.getElementById("device-status-text");
const lastSeenEl = document.getElementById("last-seen");
const feedList = document.getElementById("feed-list");
const tagsList = document.getElementById("tags-list");
const unknownList = document.getElementById("unknown-list");
const addTagForm = document.getElementById("add-tag-form");
const lightbox = document.getElementById("lightbox");
const lightboxImg = document.getElementById("lightbox-img");
const kpiRow = document.getElementById("kpi-row");
const insightsList = document.getElementById("insights-list");
const heatmapEl = document.getElementById("heatmap");
const filterStart = document.getElementById("filter-start");
const filterEnd = document.getElementById("filter-end");
const filterUser = document.getElementById("filter-user");
const filterReset = document.getElementById("filter-reset");
const directionChips = document.querySelectorAll("#filter-direction-chips .chip");
const resultChips = document.querySelectorAll("#filter-result-chips .chip");

let tagsCache = {}; // uid -> {name, active}
let allLogs = []; // latest 50 raw log entries from Firestore, unfiltered
let filters = { start: "", end: "", direction: "All", result: "All", user: "All" };

// ───────── Auth (shared admin password) ─────────
loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  adminPassword = document.getElementById("password").value;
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

// ───────── Polling (replaces Firestore real-time listeners) ─────────
let pollTimer = null;
let lastSig = "";
const photoCache = {}; // photoId -> Promise<dataUrl>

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
  try {
    const data = await api("getData");
    renderStatus(data.status);
    const sig = JSON.stringify([data.logs, data.tags]);
    if (sig === lastSig) return; // nothing changed, skip re-render
    lastSig = sig;
    tagsCache = data.tags;
    allLogs = data.logs;
    renderTags();
    populateUserFilter();
    renderUnknownTags(allLogs); // enrollment task — always full data, not filtered
    applyFiltersAndRender();
  } catch (err) {
    console.error(err);
  }
}

function renderStatus(status) {
  const lastSeenMs = status && status.lastSeen ? status.lastSeen : 0;
  const isOnline = lastSeenMs > 0 && Date.now() - lastSeenMs < 2 * 60 * 1000;
  statusPill.classList.toggle("online", isOnline);
  statusPill.classList.toggle("offline", !isOnline);
  statusText.textContent = isOnline ? "Online" : "Offline";
  lastSeenEl.textContent = lastSeenMs
    ? `last seen ${new Date(lastSeenMs).toLocaleTimeString()}`
    : "never connected";
}

async function tagAction(action, data) {
  try {
    await api(action, data);
  } catch (err) {
    alert("Could not save: " + err.message);
  }
  lastSig = "";
  refresh();
}

function loadPhoto(id) {
  if (!photoCache[id]) {
    photoCache[id] = api("getPhoto", { id })
      .then((r) => "data:image/jpeg;base64," + r.base64)
      .catch(() => { delete photoCache[id]; return ""; });
  }
  return photoCache[id];
}

// ───────── Filters ─────────
function populateUserFilter() {
  const current = filterUser.value;
  const uids = Object.keys(tagsCache);
  filterUser.innerHTML = '<option value="All">All</option>';
  uids.forEach((uid) => {
    const opt = document.createElement("option");
    opt.value = uid;
    opt.textContent = tagsCache[uid].name || uid;
    filterUser.appendChild(opt);
  });
  if (uids.includes(current)) filterUser.value = current;
}

function setupFilterListeners() {
  filterStart.addEventListener("change", () => { filters.start = filterStart.value; applyFiltersAndRender(); });
  filterEnd.addEventListener("change", () => { filters.end = filterEnd.value; applyFiltersAndRender(); });
  filterUser.addEventListener("change", () => { filters.user = filterUser.value; applyFiltersAndRender(); });

  directionChips.forEach((chip) => chip.addEventListener("click", () => {
    directionChips.forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    filters.direction = chip.dataset.value;
    applyFiltersAndRender();
  }));
  resultChips.forEach((chip) => chip.addEventListener("click", () => {
    resultChips.forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    filters.result = chip.dataset.value;
    applyFiltersAndRender();
  }));

  filterReset.addEventListener("click", () => {
    filters = { start: "", end: "", direction: "All", result: "All", user: "All" };
    filterStart.value = "";
    filterEnd.value = "";
    filterUser.value = "All";
    directionChips.forEach((c) => c.classList.toggle("active", c.dataset.value === "All"));
    resultChips.forEach((c) => c.classList.toggle("active", c.dataset.value === "All"));
    applyFiltersAndRender();
  });
}
setupFilterListeners();

function getFilteredLogs() {
  return allLogs.filter((e) => {
    if (filters.direction !== "All" && e.reader !== filters.direction) return false;
    if (filters.result !== "All" && e.result !== filters.result) return false;
    if (filters.user !== "All" && e.uid !== filters.user) return false;
    if (filters.start) {
      const startTs = new Date(filters.start + "T00:00:00").getTime() / 1000;
      if ((e.timestamp || 0) < startTs) return false;
    }
    if (filters.end) {
      const endTs = new Date(filters.end + "T23:59:59").getTime() / 1000;
      if ((e.timestamp || 0) > endTs) return false;
    }
    return true;
  });
}

function applyFiltersAndRender() {
  const filtered = getFilteredLogs();
  renderFeed(filtered);
  renderKPIs(filtered);
  renderInsights(filtered);
  renderHeatmap(filtered);
}

// ───────── Render: feed ─────────
async function renderFeed(entries) {
  if (entries.length === 0) {
    feedList.innerHTML = '<p class="empty-state">No activity yet — scans will appear here in real time.</p>';
    return;
  }

  feedList.innerHTML = "";
  for (const entry of entries) {
    const el = document.createElement("div");
    el.className = `feed-entry ${entry.result === "granted" ? "granted" : "denied"}`;

    if (entry.photoId) {
      const img = document.createElement("img");
      img.className = "feed-thumb";
      img.alt = "snapshot";
      loadPhoto(entry.photoId).then((src) => { if (src) img.src = src; });
      img.addEventListener("click", () => img.src && openLightbox(img.src));
      el.appendChild(img);
    } else {
      const placeholder = document.createElement("div");
      const tagNameForInitials = tagsCache[entry.uid]?.name;
      if (entry.result === "granted") {
        placeholder.className = "feed-thumb-initials granted";
        placeholder.textContent = tagNameForInitials
          ? tagNameForInitials.trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase()
          : "?";
      } else {
        placeholder.className = "feed-thumb-initials denied";
        placeholder.textContent = "✕";
      }
      el.appendChild(placeholder);
    }

    const main = document.createElement("div");
    main.className = "feed-main";
    const tagName = tagsCache[entry.uid]?.name;
    main.innerHTML = `
      <span class="feed-badge ${entry.reader === "entry" ? "entry" : "exit"}">${entry.reader || "?"}</span>
      <span class="feed-uid">${tagName || entry.uid}</span>
      <div class="feed-meta">${entry.result === "granted" ? "Access granted" : "Access denied"}${tagName ? ` · ${entry.uid}` : ""}</div>
    `;
    el.appendChild(main);

    const time = document.createElement("div");
    time.className = "feed-time";
    time.textContent = entry.timestamp ? new Date(entry.timestamp * 1000).toLocaleString() : "";
    el.appendChild(time);

    feedList.appendChild(el);
  }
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
    const timestamps = filtered.map((e) => e.timestamp).filter(Boolean);
    const earliest = new Date(Math.min(...timestamps) * 1000);
    const latest = new Date(Math.max(...timestamps) * 1000);
    const fmt = (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    rangeLabel = earliest.toDateString() === latest.toDateString() ? fmt(earliest) : `${fmt(earliest)} – ${fmt(latest)}`;
  }

  const tiles = [
    { label: "Total events", value: total, sub: `${entryCount} entries · ${exitCount} exits` },
    { label: "Granted rate", value: `${rate}%`, sub: `${grantedCount} of ${total}` },
    { label: "Unauthorized attempts", value: deniedCount, sub: "denied or unrecognized tag" },
    { label: "Date range", value: rangeLabel, sub: `${total} events shown` },
  ];

  kpiRow.innerHTML = tiles.map((t) => `
    <div class="kpi-tile">
      <div class="kpi-label">${t.label}</div>
      <div class="kpi-value">${t.value}</div>
      <div class="kpi-sub">${t.sub}</div>
    </div>
  `).join("");
}

// ───────── Render: insights ─────────
function renderInsights(filtered) {
  if (filtered.length === 0) {
    insightsList.innerHTML = '<div class="insight-line">Not enough activity yet to generate insights.</div>';
    return;
  }

  const lines = [];
  const total = filtered.length;
  const grantedCount = filtered.filter((e) => e.result === "granted").length;
  const deniedCount = total - grantedCount;
  const rate = Math.round((grantedCount / total) * 100);
  lines.push(`${rate}% of scans in this view were granted (${grantedCount} of ${total}).`);

  if (deniedCount > 0) {
    lines.push(`${deniedCount} unauthorized attempt${deniedCount === 1 ? "" : "s"} in this view.`);
  }

  const hourCounts = {};
  filtered.forEach((e) => {
    if (!e.timestamp) return;
    const h = new Date(e.timestamp * 1000).getHours();
    hourCounts[h] = (hourCounts[h] || 0) + 1;
  });
  const peakHour = Object.keys(hourCounts).sort((a, b) => hourCounts[b] - hourCounts[a])[0];
  if (peakHour !== undefined) {
    const hourLabel = new Date(2000, 0, 1, peakHour).toLocaleTimeString([], { hour: "numeric" });
    lines.push(`Busiest hour is around ${hourLabel} (${hourCounts[peakHour]} scans).`);
  }

  const tagCounts = {};
  filtered.forEach((e) => { tagCounts[e.uid] = (tagCounts[e.uid] || 0) + 1; });
  const topUid = Object.keys(tagCounts).sort((a, b) => tagCounts[b] - tagCounts[a])[0];
  if (topUid) {
    const name = tagsCache[topUid]?.name || topUid;
    lines.push(`Most active tag: ${name} (${tagCounts[topUid]} scans).`);
  }

  insightsList.innerHTML = lines.map((l) => `<div class="insight-line">${l}</div>`).join("");
}

// ───────── Render: heatmap ─────────
function renderHeatmap(filtered) {
  const counts = Array.from({ length: 7 }, () => Array(24).fill(0));
  filtered.forEach((e) => {
    if (!e.timestamp) return;
    const d = new Date(e.timestamp * 1000);
    counts[d.getDay()][d.getHours()]++;
  });
  const max = Math.max(1, ...counts.flat());
  const dayLabels = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  let html = '<div class="heatmap-corner"></div>';
  for (let h = 0; h < 24; h++) {
    html += `<div class="heatmap-hour-label">${h % 3 === 0 ? h : ""}</div>`;
  }
  for (let d = 0; d < 7; d++) {
    html += `<div class="heatmap-day-label">${dayLabels[d]}</div>`;
    for (let h = 0; h < 24; h++) {
      const count = counts[d][h];
      const intensity = count / max;
      const bg = count === 0 ? "var(--panel-2)" : `rgba(199, 154, 86, ${0.15 + intensity * 0.75})`;
      html += `<div class="heatmap-cell" style="background:${bg}" title="${dayLabels[d]} ${h}:00 — ${count} event${count === 1 ? "" : "s"}"></div>`;
    }
  }
  heatmapEl.innerHTML = html;
}

// ───────── Render: tags ─────────
function renderTags() {
  const uids = Object.keys(tagsCache);
  if (uids.length === 0) {
    tagsList.innerHTML = '<p class="empty-state">No tags yet.</p>';
    return;
  }
  tagsList.innerHTML = "";
  uids.forEach((uid) => {
    const tag = tagsCache[uid];
    const row = document.createElement("div");
    row.className = `tag-row ${tag.active === false ? "inactive" : ""}`;
    row.innerHTML = `
      <div class="tag-info">
        <div class="tag-name">${tag.name || "(unnamed)"}</div>
        <div class="tag-uid">${uid}</div>
      </div>
      <div class="tag-actions">
        <button class="icon-btn toggle-btn">${tag.active === false ? "Enable" : "Disable"}</button>
        <button class="icon-btn rename-btn">Rename</button>
        <button class="icon-btn danger remove-btn">Remove</button>
      </div>
    `;
    row.querySelector(".toggle-btn").addEventListener("click", () =>
      tagAction("setTag", { uid, active: tag.active === false })
    );
    row.querySelector(".rename-btn").addEventListener("click", () => {
      const newName = prompt("New name for this tag:", tag.name || "");
      if (newName) tagAction("setTag", { uid, name: newName });
    });
    row.querySelector(".remove-btn").addEventListener("click", () => {
      if (confirm(`Remove tag "${tag.name || uid}"? This revokes its access.`)) {
        tagAction("deleteTag", { uid });
      }
    });
    tagsList.appendChild(row);
  });
}

// ───────── Render: unrecognized scans ─────────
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
    unknownList.innerHTML = '<p class="empty-state">None right now.</p>';
    return;
  }
  unknownList.innerHTML = "";
  unknowns.forEach((uid) => {
    const row = document.createElement("div");
    row.className = "tag-row";
    row.innerHTML = `
      <div class="tag-info">
        <div class="tag-uid">${uid}</div>
      </div>
      <div class="tag-actions">
        <button class="icon-btn add-btn">Name &amp; add</button>
      </div>
    `;
    row.querySelector(".add-btn").addEventListener("click", () => {
      const name = prompt("Name for this tag:", "");
      if (name) tagAction("setTag", { uid, name, active: true });
    });
    unknownList.appendChild(row);
  });
}

// ───────── Add tag form ─────────
addTagForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const uidInput = document.getElementById("new-tag-uid");
  const nameInput = document.getElementById("new-tag-name");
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
