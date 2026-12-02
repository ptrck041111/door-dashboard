/**
 * Door Access backend — Google Apps Script bound to a Google Sheet.
 *
 * Setup:
 *  1. In your Google Sheet: Extensions > Apps Script, paste this file.
 *  2. Run setup() once and allow the permissions (Sheets + Drive).
 *  3. Project Settings > Script properties, add:
 *       ADMIN_PASSWORD  = password for the dashboard
 *       DEVICE_TOKEN    = long random text the door device sends
 *  4. Deploy > New deployment > Web app
 *       Execute as: Me   |   Who has access: Anyone
 *  5. Copy the web app URL into config.js.
 *  (After editing this file later, use Deploy > Manage deployments > New version.)
 *
 * After updating this file: run protectLogs() once (makes the logs sheet read-only for
 * everyone except you), then Deploy > Manage deployments > New version.
 *
 * Sheet tabs created automatically:
 *   logs: timestamp | uid | reader | result | photoId
 *   tags: uid | name | active
 */

const P = PropertiesService.getScriptProperties();
const DEVICE_ACTIONS = ["log", "heartbeat", "tags", "sync"];
const TZ = () => Session.getScriptTimeZone(); // set in appsscript.json (Asia/Manila)

const norm = (s) => String(s || "").replace(/[\s:-]/g, "").toUpperCase();

// ───────── Sheets ─────────
function sheet_(name, headers, textCols) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(headers);
    sh.getRange(textCols).setNumberFormat("@"); // keep UIDs as text (e.g. "36E51407")
  }
  return sh;
}
const logsSheet_ = () => sheet_("logs", ["timestamp", "uid", "reader", "result", "photoId"], "B:B");
const tagsSheet_ = () => sheet_("tags", ["uid", "name", "active"], "A:A");

function setup() {
  logsSheet_();
  tagsSheet_();
  photoFolder_(); // triggers the Drive permission prompt
  protectLogs();
}

// Records must not be deleted or edited by hand: only this script (running as you) may write to "logs".
function protectLogs() {
  const sh = logsSheet_();
  const already = sh.getProtections(SpreadsheetApp.ProtectionType.SHEET);
  if (already.length) return;
  const p = sh.protect().setDescription("Access records - read only");
  p.addEditor(Session.getEffectiveUser());
  p.removeEditors(p.getEditors().filter((u) => u.getEmail() !== Session.getEffectiveUser().getEmail()));
  if (p.canDomainEdit()) p.setDomainEdit(false);
}

// ───────── Entry points ─────────
function doGet(e) {
  const req = e.parameter || {};
  // GET is only for the door device (easy for the modem); admin actions use POST.
  if (!DEVICE_ACTIONS.includes(req.action)) return out_({ ok: true, service: "door-access" });
  return out_(handle_(req));
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return out_({ error: "bad request" });
  }
  return out_(handle_(req));
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
const denied_ = () => ({ error: "denied" });

function handle_(r) {
  const isAdmin = !!r.password && r.password === P.getProperty("ADMIN_PASSWORD");
  const isDevice = !!r.token && r.token === P.getProperty("DEVICE_TOKEN");
  switch (r.action) {
    // door device
    case "log":       return isDevice ? addLog_(r) : denied_();
    case "photo":     return isDevice ? addPhoto_(r) : denied_(); // ESP32-CAM snapshot (POST)
    case "heartbeat": return isDevice ? heartbeat_(r) : denied_();
    case "sync":      return isDevice ? sync_(r) : denied_(); // heartbeat + unlock check + tag list in ONE call
    case "tags":      return isDevice ? { uids: activeUids_() } : denied_();
    // dashboard
    case "login":     return isAdmin ? { ok: true } : denied_();
    case "getData":   return isAdmin ? getData_() : denied_();
    case "getRange":  return isAdmin ? getRange_(r) : denied_();   // records for a date range / one hour
    case "getCounts": return isAdmin ? getCounts_(r.year) : denied_(); // calendar: events per day and hour
    case "getPhoto":  return isAdmin ? getPhoto_(r.id) : denied_();
    case "setTag":    return isAdmin ? setTag_(r) : denied_();
    case "deleteTag": return isAdmin ? { error: "deleting is disabled" } : denied_(); // nothing can be removed
    case "unlock":
      if (!isAdmin) return denied_();
      P.setProperty("pendingUnlock", "1");
      return { ok: true };
    default:          return { error: "unknown action" };
  }
}

function locked_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

// ───────── Device actions ─────────
function addLog_(r) {
  const given = Number(r.timestamp);
  const ts = given > 1.6e9 ? given : Math.floor(Date.now() / 1000); // server time if the device has none
  let photoId = r.photoBase64 ? savePhoto_(r.photoBase64) : "";
  const reader = String(r.reader || "");
  return locked_(() => {
    // A camera photo for this reader may have arrived just before this log row.
    if (!photoId) {
      const key = "pendingPhoto_" + reader;
      const pend = P.getProperty(key);
      if (pend) {
        try {
          const o = JSON.parse(pend);
          if (Date.now() - o.t <= 120000) photoId = o.id;
        } catch (err) {}
        P.deleteProperty(key);
      }
    }
    logsSheet_().appendRow([ts, norm(r.uid), reader, String(r.result || ""), photoId]);
    return { ok: true };
  });
}

// Camera nodes send only a photo and which reader it belongs to ("entry" or "exit").
// It is attached to the newest log row of that reader that has no photo yet
// (within 2 minutes). If the log row has not arrived yet, the photo waits
// and addLog_ attaches it.
function addPhoto_(r) {
  if (!r.photoBase64) return { error: "no photo" };
  const reader = String(r.reader || "");
  const photoId = savePhoto_(r.photoBase64);
  return locked_(() => {
    const sh = logsSheet_();
    const last = sh.getLastRow();
    const nowSec = Math.floor(Date.now() / 1000);
    if (last >= 2) {
      const from = Math.max(2, last - 19); // look at the newest 20 rows
      const rows = sh.getRange(from, 1, last - from + 1, 5).getValues();
      for (let i = rows.length - 1; i >= 0; i--) {
        if (String(rows[i][2]) === reader && !rows[i][4] && nowSec - Number(rows[i][0]) <= 120) {
          sh.getRange(from + i, 5).setValue(photoId);
          return { ok: true, attached: true };
        }
      }
    }
    P.setProperty("pendingPhoto_" + reader, JSON.stringify({ id: photoId, t: Date.now() }));
    return { ok: true, attached: false };
  });
}

// Device calls this every ~45 s: marks it online, stores the battery voltage and picks up "Unlock now".
function heartbeat_(r) {
  P.setProperty("lastSeen", String(Date.now()));
  const v = Number(r && r.batt);
  if (v > 1) P.setProperty("battery", JSON.stringify({ v: Math.round(v * 100) / 100, t: Date.now() }));
  const unlock = P.getProperty("pendingUnlock") === "1";
  if (unlock) P.deleteProperty("pendingUnlock");
  return { ok: true, unlock: unlock };
}

// One round trip instead of two (heartbeat + tag list): shorter time before the next scan log can be sent.
function sync_(r) {
  const h = heartbeat_(r);
  return { ok: true, unlock: h.unlock, uids: activeUids_() };
}

function activeUids_() {
  return readTags_().filter((t) => t.active).map((t) => t.uid);
}

// ───────── Dashboard actions ─────────
function readTags_() {
  const sh = tagsSheet_();
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, 3).getValues().map((row) => ({
    uid: norm(row[0]),
    name: String(row[1]),
    active: row[2] !== false && String(row[2]).toLowerCase() !== "false",
  }));
}

// One log row -> object. Date and time are formatted here, in the script time zone, so the
// records table and the calendar always agree no matter where the dashboard is opened.
function logObj_(row, tz) {
  const ts = Number(row[0]);
  const d = new Date(ts * 1000);
  return {
    timestamp: ts,
    uid: norm(row[1]),
    reader: row[2],
    result: row[3],
    photoId: row[4] || "",
    day: Utilities.formatDate(d, tz, "yyyy-MM-dd"),
    date: Utilities.formatDate(d, tz, "MMM d, yyyy"),
    time: Utilities.formatDate(d, tz, "h:mm:ss a"),
  };
}

function tagsMap_() {
  const tags = {};
  readTags_().forEach((t) => (tags[t.uid] = { name: t.name, active: t.active }));
  return tags;
}

function batteryInfo_() {
  try {
    const b = JSON.parse(P.getProperty("battery") || "null");
    return b && b.v ? b : null;
  } catch (err) {
    return null;
  }
}

// Polled by the dashboard every few seconds: keep it light (latest 100 records + tags + status).
function getData_() {
  const sh = logsSheet_();
  const last = sh.getLastRow();
  const tz = TZ();
  let logs = [];
  if (last > 1) {
    const start = Math.max(2, last - 99); // most recent 100
    logs = sh.getRange(start, 1, last - start + 1, 5).getValues().reverse().map((row) => logObj_(row, tz));
  }
  return {
    logs: logs,
    total: Math.max(0, last - 1),
    tags: tagsMap_(),
    status: { lastSeen: Number(P.getProperty("lastSeen")) || 0, battery: batteryInfo_() },
  };
}

const parseTs_ = (txt) => Utilities.parseDate(txt, TZ(), "yyyy-MM-dd HH:mm:ss").getTime() / 1000;
const pad2_ = (n) => (n < 10 ? "0" : "") + n;

// Records between two dates (yyyy-MM-dd, inclusive) or, when "hour" (0-23) is given, inside that hour of "from".
function getRange_(r) {
  const from = String(r.from || "2000-01-01");
  const to = String(r.to || r.from || "2100-12-31");
  let lo = parseTs_(from + " 00:00:00");
  let hi = parseTs_(to + " 23:59:59");
  if (r.hour !== undefined && r.hour !== null && r.hour !== "") {
    const h = pad2_(Number(r.hour));
    lo = parseTs_(from + " " + h + ":00:00");
    hi = parseTs_(from + " " + h + ":59:59");
  }
  const sh = logsSheet_();
  const last = sh.getLastRow();
  const tz = TZ();
  const out = [];
  if (last > 1) {
    const rows = sh.getRange(2, 1, last - 1, 5).getValues();
    for (let i = rows.length - 1; i >= 0 && out.length < 1000; i--) {
      const ts = Number(rows[i][0]);
      if (ts >= lo && ts <= hi) out.push(logObj_(rows[i], tz));
    }
  }
  return { logs: out };
}

// Number of events per day and hour for one year: { "2026-12-01": [0,0,...24 numbers], ... }
function getCounts_(yearIn) {
  const year = Number(yearIn) || new Date().getFullYear();
  const sh = logsSheet_();
  const last = sh.getLastRow();
  const cache = CacheService.getScriptCache();
  const key = "counts_" + year + "_" + last;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);

  const days = {};
  if (last > 1) {
    const lo = parseTs_(year + "-01-01 00:00:00");
    const hi = parseTs_(year + "-12-31 23:59:59");
    const ts = sh.getRange(2, 1, last - 1, 1).getValues();
    const tz = TZ();
    for (let i = 0; i < ts.length; i++) {
      const t = Number(ts[i][0]);
      if (!(t >= lo && t <= hi)) continue;
      const parts = Utilities.formatDate(new Date(t * 1000), tz, "yyyy-MM-dd-H").split("-"); // 2026-12-01-5
      const day = parts[0] + "-" + parts[1] + "-" + parts[2];
      if (!days[day]) days[day] = new Array(24).fill(0);
      days[day][Number(parts[3])]++;
    }
  }
  const res = { year: year, days: days };
  try { cache.put(key, JSON.stringify(res), 60); } catch (err) {}
  return res;
}

function findTagRow_(sh, uid) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const uids = sh.getRange(2, 1, last - 1, 1).getValues().map((x) => norm(x[0]));
  const i = uids.indexOf(uid);
  return i === -1 ? -1 : i + 2;
}

function setTag_(r) {
  const uid = norm(r.uid);
  if (!uid) return { error: "uid required" };
  return locked_(() => {
    const sh = tagsSheet_();
    const row = findTagRow_(sh, uid);
    if (row === -1) {
      sh.appendRow([uid, r.name || "", r.active !== false]);
    } else {
      if (r.name !== undefined) sh.getRange(row, 2).setValue(r.name);
      if (r.active !== undefined) sh.getRange(row, 3).setValue(!!r.active);
    }
    return { ok: true };
  });
}

// ───────── Photos (stored privately in Drive, not in the sheet) ─────────
function photoFolder_() {
  const it = DriveApp.getFoldersByName("door-photos");
  return it.hasNext() ? it.next() : DriveApp.createFolder("door-photos");
}

function savePhoto_(b64) {
  const blob = Utilities.newBlob(Utilities.base64Decode(b64), "image/jpeg", Date.now() + ".jpg");
  return photoFolder_().createFile(blob).getId();
}

function getPhoto_(id) {
  const folder = photoFolder_();
  const file = DriveApp.getFileById(id);
  const parents = file.getParents();
  if (!parents.hasNext() || parents.next().getId() !== folder.getId()) return denied_();
  return { base64: Utilities.base64Encode(file.getBlob().getBytes()) };
}
