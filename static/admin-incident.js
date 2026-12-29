// Authority Authentication Guard: Block unauthorized citizens
if (!sessionStorage.getItem('lifeline_admin_auth')) {
  alert("Restricted Access: You must log in via the Authority Command Center to view or allocate rescue resources.");
  window.location.href = '/admin';
}

// LifeLine Incident Detail & Human Manual Resource Manager JS Engine
let detailMap;
let incidentMarker = null;
let nearbyAdminLayer = null;
let currentIncidentCode = "INC-2026-0001";
let currentIncidentData = null;

function formatEta(minutes) {
  const m = Number(minutes);
  if (!isFinite(m) || m < 0) return 'Calculating...';
  if (m < 1) return '< 1 min';
  if (m < 60) return `${m.toFixed(1)} mins`;
  const hrs = Math.floor(m / 60);
  const rem = Math.round(m % 60);
  return rem > 0 ? `${hrs} hr ${rem} min` : `${hrs} hr`;
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, s => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[s]));
}

document.addEventListener("DOMContentLoaded", () => {
  const urlParams = new URLSearchParams(window.location.search);
  const codeParam = urlParams.get('id');
  if (codeParam) {
    currentIncidentCode = codeParam;
  }

  document.getElementById('codeTitle').innerText = currentIncidentCode;
  const trackBtn = document.getElementById('trackIncidentBtn');
  if (trackBtn) trackBtn.href = `/track?id=${currentIncidentCode}`;

  initDetailMap();
  fetchIncidentDetails();
  fetchUnits();

  // Manual Unit Assign Event
  document.getElementById('manualAssignBtn').addEventListener('click', handleManualAssign);
  
  // AI MILP Assign Event
  document.getElementById('aiAssignBtn').addEventListener('click', handleAiAssign);
});

function initDetailMap() {
  detailMap = L.map('detailMap').setView([28.6752, 77.5020], 14);
  
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(detailMap);
}

async function fetchIncidentDetails() {
  try {
    const res = await fetch(`/api/incidents/${currentIncidentCode}`);
    if (!res.ok) {
      alert("Incident code not found.");
      window.location.href = "/";
      return;
    }

    const data = await res.json();
    const inc = data.incident;
    const assignedUnit = data.assigned_unit;
    const disp = data.dispatch;
    const station = data.station;
    currentIncidentData = inc;

    document.getElementById('descriptionText').innerText = inc.description || "No situation description provided.";
    document.getElementById('demandsText').innerText = inc.demands || "Standard Disaster Emergency Relief";
    document.getElementById('severityBadge').innerText = `Severity Level ${floatFormat(inc.composite_severity || inc.severity)} / 5.0`;
    document.getElementById('statusBadge').innerText = inc.status;
    document.getElementById('coordsDisplay').innerText = `Lat: ${inc.latitude.toFixed(4)} | Lng: ${inc.longitude.toFixed(4)}`;
    document.getElementById('reporterName').innerText = inc.reporter_name || "Anonymous";
    document.getElementById('reporterPhone').innerText = inc.reporter_phone || "Not provided";
    document.getElementById('reportTime').innerText = inc.created_at || "Recently";

    if (disp && disp.xai_rationale) {
      const xaiBox = document.getElementById('xaiBox');
      const xaiText = document.getElementById('xaiText');
      if (xaiBox && xaiText) {
        xaiBox.classList.remove('hidden');
        xaiText.innerText = disp.xai_rationale;
      }
    }

    // Needs Chips
    const needsContainer = document.getElementById('needsChipsContainer');
    if (inc.needs) {
      needsContainer.innerHTML = inc.needs.split(',').map(n => `<span class="bg-slate-100 text-slate-800 px-2.5 py-1 rounded-lg border border-slate-200 font-medium shadow-sm">${n.trim()}</span>`).join('');
    } else {
      needsContainer.innerHTML = `<span class="text-slate-500 italic">General Rescue Assistance</span>`;
    }

    // Media Box (Renders all photos and videos attached)
    const mediaBox = document.getElementById('mediaBox');
    const images = (inc.image_url || '').split(',').map(s => s.trim()).filter(Boolean);
    const videos = (inc.video_url || '').split(',').map(s => s.trim()).filter(Boolean);

    if (images.length > 0 || videos.length > 0) {
      let mediaHtml = '<div class="grid grid-cols-1 sm:grid-cols-2 gap-3 w-full">';
      images.forEach(imgSrc => {
        mediaHtml += `
          <div class="relative rounded-xl overflow-hidden bg-black border border-slate-200 shadow-sm max-h-56 flex items-center justify-center">
            <img src="${imgSrc}" class="w-full h-full object-cover cursor-pointer hover:scale-105 transition" onclick="window.open('${imgSrc}','_blank')">
            <span class="absolute top-2 left-2 bg-blue-600/90 text-white text-[10px] font-bold px-2 py-0.5 rounded-md flex items-center gap-1 shadow">
              <i class="fa-solid fa-camera"></i> Photo
            </span>
          </div>`;
      });
      videos.forEach(vidSrc => {
        mediaHtml += `
          <div class="relative rounded-xl overflow-hidden bg-black border border-slate-200 shadow-sm max-h-56 flex items-center justify-center">
            <video src="${vidSrc}" controls class="w-full h-full object-cover"></video>
            <span class="absolute top-2 left-2 bg-red-600/90 text-white text-[10px] font-bold px-2 py-0.5 rounded-md flex items-center gap-1 shadow">
              <i class="fa-solid fa-video"></i> Video
            </span>
          </div>`;
      });
      mediaHtml += '</div>';
      mediaBox.innerHTML = mediaHtml;
    } else {
      mediaBox.innerHTML = `<span class="text-xs text-slate-500"><i class="fa-solid fa-camera text-slate-600 text-xl block mb-1"></i> No media attached</span>`;
    }

    // Map Marker
    const pinColor = inc.composite_severity >= 4 ? '#ef4444' : '#f59e0b';
    if (!incidentMarker) {
      const customIcon = L.divIcon({
        className: 'custom-pin',
        html: `<div style="background-color:${pinColor}; width:22px; height:22px; border-radius:50%; border:2px solid white; box-shadow:0 0 12px ${pinColor};"></div>`,
        iconSize: [22, 22]
      });
      incidentMarker = L.marker([inc.latitude, inc.longitude], { icon: customIcon }).addTo(detailMap);
      detailMap.setView([inc.latitude, inc.longitude], 14);
    } else {
      incidentMarker.setLatLng([inc.latitude, inc.longitude]);
    }

    // Assigned Unit Status Card
    if (assignedUnit) {
      document.getElementById('assignedUnitDisplay').innerText = `${assignedUnit.unit_code} (${assignedUnit.type})`;
      document.getElementById('assignedUnitSub').innerText = `Vehicle capacity: ${assignedUnit.capacity} persons | Speed: ${assignedUnit.speed_kmh} km/h`;
    } else if (inc.assigned_unit_code) {
      document.getElementById('assignedUnitDisplay').innerText = inc.assigned_unit_code;
      document.getElementById('assignedUnitSub').innerText = `Dispatched to incident location.`;
    } else {
      document.getElementById('assignedUnitDisplay').innerText = "Dispatch Pending";
      document.getElementById('assignedUnitSub').innerText = "Select a vehicle below to manually assign.";
    }

  } catch (err) {
    console.error("Error fetching incident details:", err);
  }
}

async function fetchUnits() {
  try {
    const res = await fetch(`/api/nearby-resources?code=${encodeURIComponent(currentIncidentCode)}`);
    const data = await res.json();
    const units = data.nearest_units || [];
    const stations = data.nearest_stations || [];

    const select = document.getElementById('unitSelect');
    if (select) {
      if (units.length === 0) {
        select.innerHTML = `<option value="">No units found</option>`;
      } else {
        select.innerHTML = units.map(u => {
          const rec = u.recommended ? '★ BEST MATCH • ' : '';
          return `<option value="${u.unit_code}" ${u.recommended ? 'selected' : ''}>
            ${rec}${u.distance_km.toFixed(2)} km (ETA ${formatEta(u.eta_minutes)}) — ${u.unit_code} [${u.station_name || 'Station'}] (${u.status})
          </option>`;
        }).join('');
      }
    }

    const badge = document.getElementById('nearbyAdminBadge');
    if (badge) {
      badge.innerText = data.discovery_source === 'OSM_LIVE' || stations.some(s => s.source === 'OSM_LIVE')
        ? 'Live OSM Facilities'
        : (data.discovery_source === 'DB_CACHE' ? 'Local Network' : 'Regional Hubs');
    }

    const listEl = document.getElementById('nearbyAdminList');
    if (listEl) {
      if (units.length === 0) {
        listEl.innerHTML = `<div class="text-slate-500 text-center py-3">No nearby response units found.</div>`;
      } else {
        listEl.innerHTML = units.slice(0, 8).map(u => {
          const isAvail = u.status === 'AVAILABLE';
          const isCurr = currentIncidentData && currentIncidentData.assigned_unit_code === u.unit_code;
          const borderCls = u.recommended
            ? 'border-emerald-300 bg-emerald-50/50'
            : (isCurr ? 'border-amber-300 bg-amber-50/50' : 'border-slate-200 bg-slate-50');
          return `
            <div class="p-2.5 rounded-xl border ${borderCls} flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-1">
                  ${u.recommended ? `<span class="px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[9px] font-bold">BEST</span>` : ''}
                  ${isCurr ? `<span class="px-1.5 py-0.5 rounded bg-amber-600 text-white text-[9px] font-bold">ASSIGNED</span>` : ''}
                  <span class="font-mono font-bold text-slate-900 text-[11px]">${escapeHtml(u.unit_code)}</span>
                </div>
                <div class="text-[11px] text-slate-700 truncate">${escapeHtml(u.station_name || 'Station')}</div>
                <div class="text-[10px] text-slate-500">${u.distance_km.toFixed(2)} km • ETA ${formatEta(u.eta_minutes)} • ${escapeHtml(u.status)}</div>
              </div>
              ${isCurr
                ? `<span class="text-[10px] font-bold text-amber-700 shrink-0">Active</span>`
                : `<button type="button" onclick="quickDispatchUnit('${escapeHtml(u.unit_code)}')" class="shrink-0 px-2.5 py-1.5 rounded-lg text-[10px] font-bold transition cursor-pointer ${isAvail ? 'bg-slate-900 hover:bg-emerald-700 text-white' : 'bg-slate-200 hover:bg-slate-300 text-slate-700'}">Dispatch</button>`
              }
            </div>
          `;
        }).join('');
      }
    }

    if (detailMap) {
      if (!nearbyAdminLayer) {
        nearbyAdminLayer = L.layerGroup().addTo(detailMap);
      } else {
        nearbyAdminLayer.clearLayers();
      }
      const pts = [];
      if (currentIncidentData && !isNaN(currentIncidentData.latitude)) {
        pts.push([currentIncidentData.latitude, currentIncidentData.longitude]);
      }
      stations.slice(0, 8).forEach(st => {
        if (!st.latitude || !st.longitude) return;
        pts.push([st.latitude, st.longitude]);
        let bg = '#4f46e5';
        if (/fire/i.test(st.station_type)) bg = '#ea580c';
        else if (/hospital|medical|trauma/i.test(st.station_type)) bg = '#059669';
        else if (/water|boat|flood/i.test(st.station_type)) bg = '#2563eb';
        const icon = L.divIcon({
          className: 'adm-nb-pin',
          html: `<div style="background-color:${bg}; width:22px; height:22px; border-radius:6px; border:2px solid white; display:flex; align-items:center; justify-content:center; color:white; font-size:10px; box-shadow:0 2px 6px rgba(0,0,0,0.3);"><i class="fa-solid fa-building-shield"></i></div>`,
          iconSize: [22, 22]
        });
        L.marker([st.latitude, st.longitude], { icon })
          .bindPopup(`<b>${escapeHtml(st.name)}</b><br>${escapeHtml(st.station_type)}<br>${st.distance_km.toFixed(2)} km • ETA ${formatEta(st.eta_minutes)}`)
          .addTo(nearbyAdminLayer);
      });
      if (pts.length > 1) {
        detailMap.fitBounds(pts, { padding: [35, 35], maxZoom: 14 });
      }
    }
  } catch (err) {
    console.error("Error fetching nearby units:", err);
  }
}

window.quickDispatchUnit = async function(unitCode) {
  const select = document.getElementById('unitSelect');
  if (select) select.value = unitCode;
  await handleManualAssign();
};

async function handleManualAssign() {
  const selectedUnitCode = document.getElementById('unitSelect').value;
  if (!selectedUnitCode) {
    alert("Please select a vehicle to assign.");
    return;
  }

  const btn = document.getElementById('manualAssignBtn');
  btn.disabled = true;
  btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Assigning...`;

  try {
    const res = await fetch('/api/incidents/assign-manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        incident_code: currentIncidentCode,
        unit_code: selectedUnitCode
      })
    });

    const data = await res.json();
    if (res.ok) {
      alert(`Successfully allocated ${selectedUnitCode} to incident ${currentIncidentCode}!`);
      fetchIncidentDetails();
      fetchUnits();
    } else {
      alert("Allocation error: " + (data.error || "Server error"));
    }
  } catch (err) {
    alert("Manual allocation failed.");
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<i class="fa-solid fa-truck-fast"></i> Manually Assign Vehicle`;
  }
}

async function handleAiAssign() {
  const btn = document.getElementById('aiAssignBtn');
  btn.disabled = true;
  btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Running Solver...`;

  try {
    const res = await fetch('/api/ml/optimize-dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ incident_code: currentIncidentCode })
    });

    const data = await res.json();
    if (res.ok && data.dispatch_plan) {
      const match = data.dispatch_plan.find(item => item.incident_code === currentIncidentCode);
      if (match) {
        document.getElementById('xaiBox').classList.remove('hidden');
        document.getElementById('xaiText').innerText = match.xai_rationale;
      } else {
        alert("AI solver finished. Check assigned unit status.");
      }
      fetchIncidentDetails();
      fetchUnits();
    }
  } catch (err) {
    alert("AI Solver failed.");
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<i class="fa-solid fa-wand-magic-sparkles text-yellow-300"></i> Auto-Assign Rescue Units`;
  }
}

function floatFormat(val) {
  const num = parseFloat(val) || 3.5;
  return num.toFixed(1);
}
