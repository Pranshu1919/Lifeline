/**
 * LifeLine Dynamic Nearby Emergency Resource Discovery Engine
 * Discovers real fire stations, hospitals/medical centers, and police/rescue posts
 * around ANY latitude/longitude worldwide via OpenStreetMap Overpass API,
 * with caching into SQLite so repeated lookups and dispatch stay instant.
 */
const https = require('https');

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
];

// Simple in-memory geo-grid cache (keyed to ~11km grid cell) to avoid hammering Overpass
const geoCache = new Map();
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371.0;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function queryOverpassEndpoint(endpointUrl, query, timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const body = 'data=' + encodeURIComponent(query);
    const parsed = new URL(endpointUrl);
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    const req = https.request({
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'LifeLine-Disaster-Response/2.0'
      },
      timeout: timeoutMs
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return finish(reject, new Error(`HTTP ${res.statusCode}`));
      }
      let data = '';
      res.on('data', chunk => {
        data += chunk;
        if (data.length > 2 * 1024 * 1024) {
          req.destroy();
          finish(reject, new Error('Response too large'));
        }
      });
      res.on('end', () => {
        try {
          finish(resolve, JSON.parse(data));
        } catch (err) {
          finish(reject, err);
        }
      });
    });

    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, new Error('Overpass hard timeout'));
    }, timeoutMs);

    req.on('timeout', () => {
      req.destroy();
      finish(reject, new Error('Overpass timeout'));
    });
    req.on('error', (err) => finish(reject, err));
    req.write(body);
    req.end();
  });
}

function mapOsmElementToFacility(el, targetLat, targetLng) {
  const tags = el.tags || {};
  const lat = el.lat != null ? el.lat : (el.center && el.center.lat);
  const lng = el.lon != null ? el.lon : (el.center && el.center.lon);
  if (lat == null || lng == null) return null;

  const name = (tags.name || tags['name:en'] || '').trim();
  const amenity = tags.amenity || '';
  const emergency = tags.emergency || '';

  let kind = null;
  if (amenity === 'fire_station' || emergency === 'fire_station') {
    kind = 'fire';
  } else if (emergency === 'ambulance_station' || amenity === 'hospital' || amenity === 'clinic') {
    kind = 'medical';
  } else if (amenity === 'police') {
    kind = 'police';
  } else if (emergency === 'disaster_response' || emergency === 'rescue' || emergency === 'water_rescue') {
    kind = 'rescue';
  } else {
    return null;
  }

  // Skip unnamed tiny clinics when named hospitals exist; keep named or fire/rescue posts
  if (!name && amenity === 'clinic') return null;

  const distKm = haversineKm(targetLat, targetLng, lat, lng);
  const addressParts = [
    tags['addr:street'],
    tags['addr:suburb'] || tags['addr:neighbourhood'],
    tags['addr:city'] || tags['addr:district'] || tags['addr:town']
  ].filter(Boolean);
  const address = addressParts.length > 0
    ? addressParts.join(', ')
    : `OpenStreetMap Verified (${lat.toFixed(4)}, ${lng.toFixed(4)})`;

  const contact = (tags.phone || tags['contact:phone'] || tags['emergency:phone'] || '112').trim();
  const codePrefix = kind === 'fire' ? 'OSM-FIRE'
    : kind === 'medical' ? 'OSM-MED'
    : kind === 'police' ? 'OSM-POL'
    : 'OSM-RES';
  const stationCode = `${codePrefix}-${el.type[0].toUpperCase()}${el.id}`;

  let stationType, defaultName, unitPrefix, unitType, capabilities, supplies, speed, capacity;
  if (kind === 'fire') {
    stationType = 'Fire & Hazmat Rescue';
    defaultName = 'Local Fire & Rescue Station';
    unitPrefix = 'FIRE';
    unitType = 'Fire Tender & Emergency Rescue Unit';
    capabilities = 'fire,burns,smoke,flames,explosion,chemical,blaze,trapped,rescue,water';
    supplies = 'High-Pressure Water Cannon, Foam Extinguishers, Hydraulic Cutters, Rescue Ladders, First Aid Trauma Pack';
    speed = 42.0;
    capacity = 6;
  } else if (kind === 'medical') {
    stationType = 'Hospital & Emergency Medical Care';
    defaultName = 'Local Hospital & Trauma Center';
    unitPrefix = 'AMB';
    unitType = 'Advanced Life Support (ALS) Ambulance';
    capabilities = 'medical,trauma,cardiac,respiratory,critical,first-aid,injuries,hospital,ambulance,bleeding';
    supplies = 'Portable Ventilator, Medical Oxygen Cylinders, AED Defibrillator, Critical Trauma Pack, Emergency Stretcher';
    speed = 50.0;
    capacity = 3;
  } else if (kind === 'police') {
    stationType = 'Rapid Response & Civic Rescue';
    defaultName = 'Local Police & Rapid Response Post';
    unitPrefix = 'RRT';
    unitType = 'Rapid Response & Crowd Evacuation Unit';
    capabilities = 'rescue,trapped,evacuation,accident,search,relief,shelter,emergency,medical,first-aid';
    supplies = 'First Aid Kit, High-Power Searchlights, Rescue Ropes, Megaphone, Emergency Radio & Stretcher';
    speed = 48.0;
    capacity = 4;
  } else {
    stationType = 'Disaster Search & Rescue Depot';
    defaultName = 'Local Disaster Rescue Station';
    unitPrefix = 'RES';
    unitType = 'Multi-Hazard Search & Rescue Vehicle';
    capabilities = 'flood,water,boat,evacuation,earthquake,collapse,rubble,trapped,search,ndrf,relief,shelter';
    supplies = 'Inflatable Lifejackets, Rescue Ropes, Hydraulic Cutters, Portable Water Filter, First Aid Trauma Pack';
    speed = 38.0;
    capacity = 8;
  }

  return {
    station_code: stationCode,
    name: name || defaultName,
    station_type: stationType,
    address,
    contact_number: contact,
    latitude: Number(lat),
    longitude: Number(lng),
    stockpile_supplies: supplies,
    status: 'ACTIVE',
    source: 'OSM_LIVE',
    kind,
    distance_km: Math.round(distKm * 100) / 100,
    unit: {
      unit_code: `${unitPrefix}-${el.type[0].toUpperCase()}${el.id}`,
      station_code: stationCode,
      station_name: name || defaultName,
      type: unitType,
      capabilities,
      supplies_payload: supplies,
      capacity,
      speed_kmh: speed,
      latitude: Number(lat),
      longitude: Number(lng),
      status: 'AVAILABLE'
    }
  };
}

/**
 * Fetches real nearby fire stations, hospitals, ambulance stations, and police/rescue posts
 * around (lat, lng) using Overpass API. Tries progressive radii (12 km -> 30 km).
 */
async function fetchNearbyOsmFacilities(lat, lng, radiusMeters = 20000) {
  const gridKey = `${lat.toFixed(1)}_${lng.toFixed(1)}_${radiusMeters}`;
  const cached = geoCache.get(gridKey);
  if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) {
    return cached.facilities;
  }

  const query = `
[out:json][timeout:6];
(
  nwr["amenity"="fire_station"](around:${radiusMeters},${lat},${lng});
  nwr["emergency"="ambulance_station"](around:${radiusMeters},${lat},${lng});
  nwr["amenity"="hospital"](around:${radiusMeters},${lat},${lng});
  nwr["amenity"="police"](around:${radiusMeters},${lat},${lng});
  nwr["emergency"~"disaster_response|rescue|water_rescue"](around:${radiusMeters},${lat},${lng});
);
out center 45;
`.trim();

  let json = null;
  try {
    // Race all mirrors in parallel so the fastest healthy Overpass server responds immediately
    json = await Promise.any(
      OVERPASS_ENDPOINTS.map(ep => queryOverpassEndpoint(ep, query, 4500).then(data => {
        if (!data || !Array.isArray(data.elements)) throw new Error('Invalid Overpass payload');
        return data;
      }))
    );
  } catch (err) {
    return [];
  }

  if (!json || !Array.isArray(json.elements)) {
    return [];
  }

  const mapped = json.elements
    .map(el => mapOsmElementToFacility(el, lat, lng))
    .filter(Boolean)
    .sort((a, b) => a.distance_km - b.distance_km);

  // Pick a balanced diverse set: up to 3 fire, 3 medical, 2 police, 2 rescue (closest first)
  const counts = { fire: 0, medical: 0, police: 0, rescue: 0 };
  const limits = { fire: 3, medical: 3, police: 2, rescue: 2 };
  const selected = [];
  const seenNames = new Set();

  for (const f of mapped) {
    const key = f.name.toLowerCase();
    if (seenNames.has(key) && f.name !== 'Local Fire & Rescue Station') continue;
    if (counts[f.kind] < limits[f.kind]) {
      counts[f.kind]++;
      seenNames.add(key);
      selected.push(f);
    }
    if (selected.length >= 10) break;
  }

  geoCache.set(gridKey, { ts: Date.now(), facilities: selected });
  return selected;
}

/**
 * Ensures SQLite DB has nearby real facilities around (lat, lng).
 * If no ACTIVE station exists within maxLocalKm, queries Overpass and inserts real results.
 */
async function ensureNearbyStationsInDb(db, lat, lng, maxLocalKm = 25) {
  const existingStations = await new Promise((resolve) => {
    db.all(`SELECT * FROM emergency_stations WHERE status = 'ACTIVE'`, [], (err, rows) => {
      resolve(err ? [] : (rows || []));
    });
  });

  const localCount = existingStations.filter(st =>
    haversineKm(lat, lng, st.latitude, st.longitude) <= maxLocalKm
  ).length;

  // Also check if we have reasonable type diversity locally (at least 3 stations within maxLocalKm)
  if (localCount >= 3) {
    return { discovered: 0, source: 'DB_CACHE' };
  }

  let osmFacilities = await fetchNearbyOsmFacilities(lat, lng, 20000);
  if (osmFacilities.length < 2) {
    const wider = await fetchNearbyOsmFacilities(lat, lng, 45000);
    if (wider.length > osmFacilities.length) {
      osmFacilities = wider;
    }
  }

  if (osmFacilities.length === 0) {
    return { discovered: 0, source: 'DB_REGIONAL_FALLBACK' };
  }

  await new Promise((resolve) => {
    db.serialize(() => {
      const stmtSt = db.prepare(`
        INSERT OR IGNORE INTO emergency_stations
          (station_code, name, station_type, address, contact_number, latitude, longitude, stockpile_supplies, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')
      `);
      const stmtUnit = db.prepare(`
        INSERT OR IGNORE INTO units
          (unit_code, station_code, station_name, type, capabilities, supplies_payload, capacity, speed_kmh, latitude, longitude, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AVAILABLE')
      `);

      for (const f of osmFacilities) {
        stmtSt.run(
          f.station_code, f.name, f.station_type, f.address,
          f.contact_number, f.latitude, f.longitude, f.stockpile_supplies
        );
        const u = f.unit;
        stmtUnit.run(
          u.unit_code, u.station_code, u.station_name, u.type,
          u.capabilities, u.supplies_payload, u.capacity, u.speed_kmh,
          u.latitude, u.longitude
        );
      }

      stmtSt.finalize();
      stmtUnit.finalize(() => resolve());
    });
  });

  console.log(`✅ [Nearby Discovery] Added ${osmFacilities.length} real OSM facilities near (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
  return { discovered: osmFacilities.length, source: 'OSM_LIVE' };
}

module.exports = {
  haversineKm,
  fetchNearbyOsmFacilities,
  ensureNearbyStationsInDb
};
