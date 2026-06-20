import { graphGetAll } from '../shared/graph.js';

const METERING_IDLE_DAYS = 90;
const METERING_ACTIVE_DAYS = 30;
const METERING_RECLAIM_MIN_INSTALLS = 10;
const METERING_RECLAIM_MIN_IDLE_PCT = 0.5;

const esc = s => s == null ? '' : String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const escCsv = v => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const $ = id => document.getElementById(id);

let tenantId = null;
let account = null;

let meteringLoading = false;
let meteringSnapshots = [];
let meteringAggregated = [];
let meteringFiltered = [];
let meteringDecodeFailures = 0;
let meteringSelectedApp = null;
let meteringTileFilter = null;
let meteringSortKey = 'app';
let meteringSortDir = 'asc';
let meteringDrillSortKey = 'daysSinceUse';
let meteringDrillSortDir = 'desc';

function sendMessage(msg) {
  return new Promise(resolve => {
    chrome.runtime.sendMessage(msg, response => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response);
    });
  });
}

async function getToken({ allowInteractive = true } = {}) {
  const res = await sendMessage({ type: 'getToken', allowInteractive });
  if (!res?.ok) throw new Error(res?.error || 'Failed to get token');
  return res.token;
}

function intuneDeviceUrl(managedDeviceId, pivot = 'overview') {
  return `https://intune.microsoft.com/#view/Microsoft_Intune_Devices/DeviceSettingsMenuBlade/~/${pivot}/mdmDeviceId/${encodeURIComponent(managedDeviceId)}`;
}

function scriptIdStorageKey(tid) {
  return `meteringScriptId:${tid}`;
}

async function loadScriptId() {
  if (!tenantId) return null;
  const key = scriptIdStorageKey(tenantId);
  const data = await chrome.storage.local.get(key);
  return data[key] || null;
}

async function saveScriptId(value) {
  if (!tenantId) return;
  await chrome.storage.local.set({ [scriptIdStorageKey(tenantId)]: value });
}

// ---- Auth UI ----

async function refreshAuthState() {
  const res = await sendMessage({ type: 'getAuthState' });
  if (res?.ok && res.signedIn) {
    tenantId = res.tenantId;
    account = res.account;
    await showSignedIn();
  } else {
    tenantId = null;
    account = null;
    showSignedOut();
  }
}

async function showSignedIn() {
  $('btnSignIn').style.display = 'none';
  $('signedInArea').style.display = '';
  $('accountLabel').textContent = account || '';
  $('signedOutNotice').style.display = 'none';
  $('settingsPanel').style.display = '';

  const v = await loadScriptId();
  $('scriptIdInput').value = v || '';
  if (v) {
    loadMetering();
  } else {
    $('meteringEmpty').style.display = '';
  }
}

function showSignedOut() {
  $('btnSignIn').style.display = '';
  $('signedInArea').style.display = 'none';
  $('signedOutNotice').style.display = '';
  $('settingsPanel').style.display = 'none';
  $('meteringEmpty').style.display = 'none';
  $('meteringMain').style.display = 'none';
  $('meteringLoading').style.display = 'none';
  $('meteringError').style.display = 'none';
}

$('btnSignIn').addEventListener('click', async () => {
  $('btnSignIn').disabled = true;
  try {
    const res = await sendMessage({ type: 'signIn' });
    if (!res?.ok) throw new Error(res?.error || 'Sign-in failed');
    await refreshAuthState();
  } catch (e) {
    $('meteringError').style.display = '';
    $('meteringError').textContent = `Sign-in failed: ${e.message || String(e)}`;
  } finally {
    $('btnSignIn').disabled = false;
  }
});

$('btnSignOut').addEventListener('click', async () => {
  await sendMessage({ type: 'signOut' });
  meteringSnapshots = [];
  meteringAggregated = [];
  meteringFiltered = [];
  await refreshAuthState();
});

$('btnSaveScriptId').addEventListener('click', async () => {
  const v = $('scriptIdInput').value.trim();
  await saveScriptId(v);
  loadMetering(true);
});

// ---- Metering load / decode / parse / aggregate (ported from index.html) ----

async function loadMetering(force = false) {
  if (meteringLoading) return;
  const scriptId = await loadScriptId();

  $('meteringEmpty').style.display = 'none';
  $('meteringLoading').style.display = 'none';
  $('meteringMain').style.display = 'none';
  $('meteringError').style.display = 'none';
  $('meteringError').textContent = '';

  if (!scriptId) {
    $('meteringEmpty').style.display = '';
    return;
  }

  meteringLoading = true;
  $('meteringLoading').style.display = '';

  try {
    const path = `beta/deviceManagement/deviceHealthScripts/${encodeURIComponent(scriptId)}/deviceRunStates?$expand=managedDevice($select=id,deviceName,userPrincipalName)&$top=200`;
    const runStates = await graphGetAll(path, () => getToken());

    const snapshots = [];
    let decodeFailures = 0;
    let errorSentinels = 0;

    for (const rs of runStates) {
      const raw = (rs.preRemediationDetectionScriptOutput || '').trim();
      if (!raw) continue;

      const md = rs.managedDevice || {};
      const deviceId = md.id || rs.id || '';
      const deviceName = md.deviceName || deviceId || '(unknown)';
      const upn = md.userPrincipalName || '';
      const lastStateUpdate = rs.lastStateUpdateDateTime || null;

      if (raw.startsWith('v1|error|')) {
        errorSentinels++;
        continue;
      }

      try {
        const decoded = await decodeMeteringPayload(raw);
        if (decoded && decoded.rows.length) {
          snapshots.push({
            deviceId, deviceName, upn,
            lastStateUpdate,
            timestamp: decoded.timestamp,
            truncated: decoded.truncated,
            rows: decoded.rows,
          });
        }
      } catch (e) {
        decodeFailures++;
      }
    }

    meteringSnapshots = snapshots;
    meteringDecodeFailures = decodeFailures + errorSentinels;
    meteringSelectedApp = null;
    meteringTileFilter = null;
    aggregateMetering();

    $('meteringLoading').style.display = 'none';
    $('meteringMain').style.display = '';
    showMeteringAppsView();
    renderMeteringTab();
  } catch (e) {
    $('meteringLoading').style.display = 'none';
    $('meteringError').style.display = '';
    $('meteringError').textContent = `Failed to load metering data: ${e.message || String(e)}`;
  } finally {
    meteringLoading = false;
  }
}

async function decodeMeteringPayload(b64) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream not supported in this browser');
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const text = await new Response(stream).text();
  return parseMeteringPayload(text);
}

function parseMeteringPayload(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) throw new Error('payload too short');
  const headerParts = lines[0].split('|');
  if (headerParts[0] !== 'v1') throw new Error('unsupported version: ' + headerParts[0]);
  const timestamp = headerParts[1] || '';
  let truncated = null;
  for (let i = 2; i < headerParts.length; i++) {
    const eq = headerParts[i].indexOf('=');
    if (eq < 0) continue;
    const k = headerParts[i].slice(0, eq);
    const v = headerParts[i].slice(eq + 1);
    if (k === 'truncated') truncated = v;
  }
  const rows = [];
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const parts = line.split('|');
    if (parts.length !== 5) continue;
    const days = parseInt(parts[4], 10);
    if (!parts[0] || Number.isNaN(days)) continue;
    rows.push({
      app: parts[0],
      publisher: parts[1] || '',
      version: parts[2] || '',
      userInitial: parts[3] || '?',
      daysSinceUse: days,
    });
  }
  return { timestamp, truncated, rows };
}

function aggregateMetering() {
  const byApp = new Map();
  for (const snap of meteringSnapshots) {
    for (const row of snap.rows) {
      const key = row.app;
      if (!byApp.has(key)) {
        byApp.set(key, {
          app: row.app,
          publisherCounts: new Map(),
          installsSet: new Set(),
          active30dSet: new Set(),
          idle90dSet: new Set(),
          neverLaunchedSet: new Set(),
          minDays: Infinity,
          deviceRows: [],
        });
      }
      const a = byApp.get(key);
      if (row.publisher) a.publisherCounts.set(row.publisher, (a.publisherCounts.get(row.publisher) || 0) + 1);
      a.installsSet.add(snap.deviceId);
      if (row.daysSinceUse < 0) {
        a.neverLaunchedSet.add(snap.deviceId);
      } else if (row.daysSinceUse < METERING_ACTIVE_DAYS) {
        a.active30dSet.add(snap.deviceId);
        if (row.daysSinceUse < a.minDays) a.minDays = row.daysSinceUse;
      } else if (row.daysSinceUse >= METERING_IDLE_DAYS) {
        a.idle90dSet.add(snap.deviceId);
        if (row.daysSinceUse < a.minDays) a.minDays = row.daysSinceUse;
      } else {
        if (row.daysSinceUse < a.minDays) a.minDays = row.daysSinceUse;
      }
      a.deviceRows.push({
        deviceId: snap.deviceId,
        deviceName: snap.deviceName,
        userInitial: row.userInitial,
        version: row.version,
        daysSinceUse: row.daysSinceUse,
        lastReported: snap.lastStateUpdate,
      });
    }
  }
  meteringAggregated = [...byApp.values()].map(a => {
    let publisher = '';
    let bestN = 0;
    for (const [p, n] of a.publisherCounts) { if (n > bestN) { bestN = n; publisher = p; } }
    return {
      app: a.app,
      publisher,
      installs: a.installsSet.size,
      active30d: a.active30dSet.size,
      idle90d: a.idle90dSet.size,
      neverLaunched: a.neverLaunchedSet.size,
      lastFleetUse: a.minDays === Infinity ? -1 : a.minDays,
      deviceRows: a.deviceRows,
    };
  });
}

function isMeteringReclaimCandidate(a) {
  if (a.installs < METERING_RECLAIM_MIN_INSTALLS) return false;
  const idleOrNever = a.idle90d + a.neverLaunched;
  return (idleOrNever / a.installs) >= METERING_RECLAIM_MIN_IDLE_PCT;
}

// ---- Rendering ----

function renderMeteringTab() {
  renderMeteringKPIs();
  applyMeteringFilter();
  renderUsageDonut();
}

function renderMeteringKPIs() {
  const devices = meteringSnapshots.length;
  $('kMeteringDevices').textContent = devices || '—';

  if (devices) {
    const now = Date.now();
    const ages = meteringSnapshots
      .map(s => s.lastStateUpdate ? (now - new Date(s.lastStateUpdate).getTime()) / 3600000 : null)
      .filter(v => v != null && !Number.isNaN(v))
      .sort((a, b) => a - b);
    if (ages.length) {
      const median = ages[Math.floor(ages.length / 2)];
      const label = median < 24 ? `${median.toFixed(0)}h` : `${(median / 24).toFixed(1)}d`;
      $('kMeteringDevicesSub').textContent = `median age: ${label}` + (meteringDecodeFailures ? ` · ${meteringDecodeFailures} failed` : '');
    } else {
      $('kMeteringDevicesSub').textContent = meteringDecodeFailures ? `${meteringDecodeFailures} failed` : '—';
    }
  } else {
    $('kMeteringDevicesSub').textContent = meteringDecodeFailures ? `${meteringDecodeFailures} failed` : '—';
  }

  $('kMeteringApps').textContent = meteringAggregated.length || '—';

  let idleTotal = 0;
  let reclaimCount = 0;
  for (const a of meteringAggregated) {
    idleTotal += a.idle90d + a.neverLaunched;
    if (isMeteringReclaimCandidate(a)) reclaimCount++;
  }
  $('kMeteringIdle').textContent = idleTotal || '—';
  $('kMeteringReclaim').textContent = reclaimCount || '—';

  $('kIdleTile').classList.toggle('active', meteringTileFilter === 'idle');
  $('kReclaimTile').classList.toggle('active', meteringTileFilter === 'reclaim');
  $('btnClearKpiFilter').style.display = meteringTileFilter ? '' : 'none';
}

function renderUsageDonut() {
  let active = 0, idle = 0, never = 0;
  for (const snap of meteringSnapshots) {
    for (const row of snap.rows) {
      if (row.daysSinceUse < 0) never++;
      else if (row.daysSinceUse < METERING_ACTIVE_DAYS) active++;
      else idle++;
    }
  }
  const total = active + idle + never;
  const buckets = [
    { label: 'Active (<30d)', count: active, color: '#2e9e6b' },
    { label: 'Idle (30d+)', count: idle, color: '#e8743b' },
    { label: 'Never launched', count: never, color: '#b42318' },
  ];

  const cx = 60, cy = 60, r = 44, stroke = 16;
  const circ = 2 * Math.PI * r;
  let offset = 0;
  const segments = buckets.map(b => {
    const pct = total ? b.count / total : 0;
    const len = pct * circ;
    const seg = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${b.color}" stroke-width="${stroke}" stroke-dasharray="${len} ${circ - len}" stroke-dashoffset="${-offset}" transform="rotate(-90 ${cx} ${cy})"></circle>`;
    offset += len;
    return seg;
  }).join('');

  $('usageDonut').innerHTML = `<svg width="${cx * 2}" height="${cy * 2}" viewBox="0 0 ${cx * 2} ${cy * 2}">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--line)" stroke-width="${stroke}"></circle>
    ${segments}
    <text x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="middle" style="font-size:16px; font-weight:700; fill:var(--ink);">${total}</text>
  </svg>`;

  $('usageDonutLegend').innerHTML = buckets.map(b =>
    `<div class="legend-item"><span class="swatch" style="background:${b.color}"></span>${esc(b.label)}: ${b.count}</div>`
  ).join('');
}

function applyMeteringFilter() {
  const q = ($('meteringFilter').value || '').toLowerCase().trim();
  meteringFiltered = meteringAggregated.filter(a => {
    if (meteringTileFilter === 'idle' && (a.idle90d + a.neverLaunched) === 0) return false;
    if (meteringTileFilter === 'reclaim' && !isMeteringReclaimCandidate(a)) return false;
    if (!q) return true;
    return (a.app || '').toLowerCase().includes(q) ||
           (a.publisher || '').toLowerCase().includes(q);
  });
  sortMeteringRows();
  renderMeteringRows();
}

function sortMeteringRows() {
  const k = meteringSortKey;
  const dir = meteringSortDir === 'desc' ? -1 : 1;
  meteringFiltered.sort((a, b) => {
    const av = a[k], bv = b[k];
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
    return String(av || '').localeCompare(String(bv || ''), undefined, { sensitivity: 'base' }) * dir;
  });
}

function renderMeteringRows() {
  const tbody = $('meteringAppRows');
  $('meteringAppCount').textContent = meteringFiltered.length;
  const truncCount = meteringSnapshots.filter(s => s.truncated).length;
  const footParts = [];
  if (truncCount) footParts.push(` · ${truncCount} device${truncCount === 1 ? '' : 's'} sent truncated snapshots`);
  if (meteringDecodeFailures) footParts.push(` · ${meteringDecodeFailures} device${meteringDecodeFailures === 1 ? '' : 's'} failed to decode`);
  $('meteringFootnote').textContent = footParts.join('');

  if (!meteringFiltered.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty">No apps to show.</td></tr>`;
    return;
  }
  tbody.innerHTML = meteringFiltered.map(a => {
    const lastUse = a.lastFleetUse < 0 ? '—' : `${a.lastFleetUse}d ago`;
    const reclaim = isMeteringReclaimCandidate(a);
    const idleCell = reclaim
      ? `<td style="font-weight:700; color:var(--accent); background:var(--accent-soft);">${a.idle90d}</td>`
      : `<td>${a.idle90d}</td>`;
    return `<tr style="cursor:pointer;" data-metering-app="${esc(a.app)}">
      <td>${esc(a.app)}</td>
      <td>${esc(a.publisher) || '—'}</td>
      <td>${a.installs}</td>
      <td>${a.active30d}</td>
      ${idleCell}
      <td>${a.neverLaunched}</td>
      <td>${lastUse}</td>
    </tr>`;
  }).join('');
}

function openMeteringDrilldown(appKey) {
  const a = meteringAggregated.find(x => x.app === appKey);
  if (!a) return;
  meteringSelectedApp = a;
  $('appsView').style.display = 'none';
  $('drillView').style.display = '';
  $('drillTitle').textContent = `${a.app} — ${a.installs} install${a.installs === 1 ? '' : 's'}, ${a.idle90d} idle 90d+, ${a.neverLaunched} never launched`;
  renderMeteringDrillRows();
}

function showMeteringAppsView() {
  meteringSelectedApp = null;
  $('drillView').style.display = 'none';
  $('appsView').style.display = '';
}

function sortMeteringDrillRows() {
  if (!meteringSelectedApp) return;
  const k = meteringDrillSortKey;
  const dir = meteringDrillSortDir === 'desc' ? -1 : 1;
  meteringSelectedApp.deviceRows.sort((a, b) => {
    const av = a[k], bv = b[k];
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
    return String(av || '').localeCompare(String(bv || ''), undefined, { sensitivity: 'base' }) * dir;
  });
}

function renderMeteringDrillRows() {
  if (!meteringSelectedApp) return;
  sortMeteringDrillRows();
  const tbody = $('meteringDrillRows');
  $('meteringDrillCount').textContent = meteringSelectedApp.deviceRows.length;
  if (!meteringSelectedApp.deviceRows.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty">No devices.</td></tr>`;
    return;
  }
  tbody.innerHTML = meteringSelectedApp.deviceRows.map(r => {
    const days = r.daysSinceUse < 0 ? 'never' : `${r.daysSinceUse}d`;
    const lastRep = r.lastReported ? new Date(r.lastReported).toISOString().slice(0, 10) : '—';
    const nameCell = r.deviceId
      ? `<a href="${intuneDeviceUrl(r.deviceId)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent); text-decoration:none;">${esc(r.deviceName)}</a>`
      : esc(r.deviceName);
    return `<tr>
      <td>${nameCell}</td>
      <td>${esc(r.userInitial)}</td>
      <td class="version">${esc(r.version) || '—'}</td>
      <td>${days}</td>
      <td>${lastRep}</td>
    </tr>`;
  }).join('');
}

function exportMeteringCSV() {
  const downloadCsv = (text, filename) => {
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };
  if (meteringSelectedApp) {
    const header = ['App', 'Device', 'UserInitial', 'Version', 'DaysSinceUse', 'LastReported'];
    const lines = [header.join(',')];
    for (const r of meteringSelectedApp.deviceRows) {
      lines.push([
        meteringSelectedApp.app, r.deviceName, r.userInitial, r.version,
        r.daysSinceUse < 0 ? 'never' : r.daysSinceUse,
        r.lastReported || '',
      ].map(escCsv).join(','));
    }
    downloadCsv(lines.join('\n'), 'software-metering-' + meteringSelectedApp.app.replace(/[^a-z0-9-]/gi, '_').slice(0, 40) + '.csv');
  } else {
    const header = ['App', 'Publisher', 'Installs', 'Active 30d', 'Idle 90d+', 'Never launched', 'Last fleet use (days ago)'];
    const lines = [header.join(',')];
    for (const a of meteringFiltered) {
      lines.push([
        a.app, a.publisher, a.installs, a.active30d, a.idle90d, a.neverLaunched,
        a.lastFleetUse < 0 ? 'never' : a.lastFleetUse,
      ].map(escCsv).join(','));
    }
    downloadCsv(lines.join('\n'), 'software-metering.csv');
  }
}

// ---- Event wiring ----

$('kIdleTile').addEventListener('click', () => {
  meteringTileFilter = meteringTileFilter === 'idle' ? null : 'idle';
  renderMeteringTab();
});
$('kReclaimTile').addEventListener('click', () => {
  meteringTileFilter = meteringTileFilter === 'reclaim' ? null : 'reclaim';
  renderMeteringTab();
});
$('btnClearKpiFilter').addEventListener('click', () => {
  meteringTileFilter = null;
  renderMeteringTab();
});

$('btnRefresh').addEventListener('click', () => loadMetering(true));
$('btnExport').addEventListener('click', exportMeteringCSV);
$('meteringFilter').addEventListener('input', applyMeteringFilter);
$('btnDrillBack').addEventListener('click', showMeteringAppsView);

$('meteringAppRows').addEventListener('click', e => {
  const tr = e.target.closest('tr[data-metering-app]');
  if (!tr) return;
  openMeteringDrilldown(tr.dataset.meteringApp);
});

document.querySelectorAll('[data-sort]').forEach(th => {
  th.addEventListener('click', () => {
    const k = th.dataset.sort;
    if (meteringSortKey === k) {
      meteringSortDir = meteringSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      meteringSortKey = k;
      meteringSortDir = ['installs', 'active30d', 'idle90d', 'neverLaunched', 'lastFleetUse'].includes(k) ? 'desc' : 'asc';
    }
    sortMeteringRows();
    renderMeteringRows();
  });
});

document.querySelectorAll('[data-sort-drill]').forEach(th => {
  th.addEventListener('click', () => {
    const k = th.dataset.sortDrill;
    if (meteringDrillSortKey === k) {
      meteringDrillSortDir = meteringDrillSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      meteringDrillSortKey = k;
      meteringDrillSortDir = k === 'daysSinceUse' ? 'desc' : 'asc';
    }
    renderMeteringDrillRows();
  });
});

refreshAuthState();
