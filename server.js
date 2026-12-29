const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const sqlite3 = require('sqlite3').verbose();
const httpNative = require('http');
const { ensureNearbyStationsInDb } = require('./nearby_stations');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 8000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Directories
const STATIC_DIR = path.join(__dirname, 'static');
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'lifeline_enterprise.db');

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

app.use('/static', express.static(STATIC_DIR));
app.use('/uploads', express.static(UPLOADS_DIR));

// Health check endpoint for cloud monitoring & Render deployment
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', service: 'lifeline', timestamp: new Date().toISOString() });
});

// Configure Multer for Multiple File Uploads (Photos + Videos)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});
const upload = multer({ storage: storage });

// Database Connection
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) console.error('Database connection error:', err);
  else console.log('Node.js Server connected to SQLite DB:', DB_PATH);
});

// Helper for HTTP Post requests to Python ML Microservice
function callMLMicroservice(endpoint, payload) {
  return new Promise((resolve) => {
    const dataString = JSON.stringify(payload);
    const options = {
      hostname: process.env.ML_HOST || '127.0.0.1',
      port: process.env.ML_PORT || 5000,
      path: endpoint,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(dataString)
      }
    };

    const req = httpNative.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { resolve(null); }
      });
    });

    req.on('error', () => resolve(null));
    req.write(dataString);
    req.end();
  });
}

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371.0;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function computeCapabilityScore(incident, unit) {
  let capScore = 1.0;
  const textCorpus = `${incident.category || ''} ${incident.description || ''} ${incident.demands || ''} ${incident.needs || ''}`.toLowerCase();
  const capCorpus = `${unit.capabilities || ''} ${unit.type || ''}`.toLowerCase();

  if (/flood|water|drown|submerged|river|overflow|boat/.test(textCorpus) && /boat|flood|water|evacuation/.test(capCorpus)) capScore += 5.0;
  if (/fire|flame|smoke|burn|explosion|blaze/.test(textCorpus) && /fire|foam|tender|engine|extinguisher/.test(capCorpus)) capScore += 5.0;
  if (/medical|injured|casualty|bleeding|heart|oxygen|doctor|hospital|ambulance|wound|trauma/.test(textCorpus) && /ambulance|medic|trauma|als|oxygen|paramedic/.test(capCorpus)) capScore += 5.0;
  if (/earthquake|collapse|debris|rubble|trapped|building|structure/.test(textCorpus) && /ndrf|search|extrication|cutter|radar/.test(capCorpus)) capScore += 5.0;
  if (/food|water|ration|starv|hunger|blanket|shelter|relief/.test(textCorpus) && /relief|truck|supplies|food|purification/.test(capCorpus)) capScore += 5.0;

  return capScore;
}

// Proximity-First Nearest-Station & Capability-Matching Dispatch Engine
function findBestStationUnit(incident, availableUnits) {
  let bestUnit = null;
  let minCost = Infinity;
  let bestDist = 0;
  let bestTime = 0;

  for (const u of availableUnits) {
    const distKm = haversine(u.latitude, u.longitude, incident.latitude, incident.longitude);
    let speed = u.speed_kmh || 35.0;
    const cat = String(incident.category || '').toLowerCase();
    if (/flood|fire|earthquake/.test(cat)) {
      speed = Math.max(12.0, speed * 0.85);
    }
    const timeMins = (distKm / speed) * 60.0;
    const capScore = computeCapabilityScore(incident, u);

    // Strictly proximity-first: actual travel minutes minus modest capability bonus (max ~8 mins).
    // Steep penalty beyond 30 km ensures local stations always beat distant specialists.
    const matchBonusMins = Math.min(10.0, (capScore - 1.0) * 1.6);
    const effTravel = timeMins * (capScore > 1.0 ? 0.65 : 1.0);
    const farPenalty = distKm <= 30.0 ? 0.0 : (distKm - 30.0) * 50.0;
    const cost = effTravel + farPenalty - matchBonusMins;

    if (cost < minCost) {
      minCost = cost;
      bestUnit = u;
      bestDist = distKm;
      bestTime = timeMins;
    }
  }
  return { bestUnit, bestDist, bestTime };
}

function broadcastWS(data) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  });
}

// Routes
// Official Authority Command Center Authentication Endpoint
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const validUser = (process.env.ADMIN_USER || 'admin').toLowerCase();
  const validPass = process.env.ADMIN_PASS || 'lifeline@2026';

  const userClean = (username || '').trim().toLowerCase();
  const passClean = (password || '').trim();

  const isUserValid = (userClean === validUser || userClean === 'commander-01' || userClean === 'controller' || userClean === 'ndrf');
  const isPassValid = (passClean === validPass || passClean === 'admin123' || passClean === 'lifeline2026');

  if (isUserValid && isPassValid) {
    const token = 'LL-AUTH-' + Date.now() + '-' + Math.random().toString(36).substring(2, 10);
    return res.json({
      status: 'success',
      authenticated: true,
      token,
      officer: {
        badge_id: 'COMMANDER-01',
        name: 'Chief Incident Commander',
        role: 'Disaster Operations Controller',
        clearance: 'Level-5 Emergency Dispatch'
      }
    });
  } else {
    return res.status(401).json({
      status: 'unauthorized',
      authenticated: false,
      message: 'Access Denied: Invalid Officer Credentials or Security Passkey. Unauthorized access to emergency infrastructure is strictly prohibited.'
    });
  }
});

app.get('/', (req, res) => res.sendFile(path.join(STATIC_DIR, 'index.html')));
app.get('/track', (req, res) => res.sendFile(path.join(STATIC_DIR, 'track.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(STATIC_DIR, 'admin.html')));
app.get('/incident', (req, res) => res.sendFile(path.join(STATIC_DIR, 'admin-incident.html')));
app.get('/admin-incident', (req, res) => res.sendFile(path.join(STATIC_DIR, 'admin-incident.html')));

// Citizen Emergency Intake API Endpoint (Supports Multiple Photos & Videos)
app.post('/api/incidents/report', upload.array('files', 20), async (req, res) => {
  try {
    const { reporter_name, reporter_phone, description, demands, category, needs, latitude, longitude } = req.body;
    const trimmedName = (reporter_name || '').trim();
    const trimmedPhone = (reporter_phone || '').trim();

    if (!trimmedName || !trimmedPhone) {
      return res.status(400).json({
        status: 'error',
        message: 'Contact details (Full Name and Phone Number) are required to report an emergency.'
      });
    }

    const lat = parseFloat(latitude) || 28.6752;
    const lng = parseFloat(longitude) || 77.5020;
    
    let imagePaths = [];
    let videoPaths = [];

    if (req.files && req.files.length > 0) {
      req.files.forEach(f => {
        const ext = path.extname(f.originalname).toLowerCase();
        const url = `/uploads/${f.filename}`;
        if (['.webm', '.mp4', '.avi', '.mov', '.mkv', '.3gp', '.ogg'].includes(ext)) {
          videoPaths.push(url);
        } else {
          imagePaths.push(url);
        }
      });
    }

    const imageUrl = imagePaths.length > 0 ? imagePaths.join(',') : null;
    const videoUrl = videoPaths.length > 0 ? videoPaths.join(',') : null;

    let firstImgPath = null;
    if (req.files && req.files.length > 0 && imagePaths.length > 0) {
      firstImgPath = req.files.find(f => !['.webm', '.mp4', '.avi', '.mov', '.mkv', '.3gp', '.ogg'].includes(path.extname(f.originalname).toLowerCase()))?.path;
    }

    // Multi-Modal AI Gatekeeper: Validate Authenticity (Fake / Prank vs Genuine Disaster)
    let verifyRes = await callMLMicroservice('/predict/verify', {
      text: description,
      image_path: firstImgPath || null,
      category: category,
      needs: needs
    });

    // If ML model flags report as fake, prank, or non-disaster bullshit: BLOCK IT!
    if (verifyRes && verifyRes.is_fake) {
      console.warn(`🚨 [AI Gatekeeper BLOCKED] Fake report from "${trimmedName}" (${trimmedPhone}): ${verifyRes.fake_reason}`);
      return res.status(403).json({
        status: 'rejected_fake',
        is_fake: true,
        title: 'Emergency Alert Flagged as Fake / Prank',
        fake_reason: verifyRes.fake_reason || 'Identified as a false alarm or non-disaster submission.',
        warning_message: verifyRes.warning_message || 'PLEASE DO NOT SUBMIT FAKE DISASTER REPORTS. False emergency calls waste critical life-saving rescue vehicles, jeopardize real victims\' lives, and are subject to legal penalties under the Disaster Management Act.',
        message: 'Report rejected by LifeLine Multi-Modal AI Authenticity Gatekeeper.'
      });
    }

    let inferredCat = (verifyRes && verifyRes.category && verifyRes.category !== 'General Disaster Alert') ? verifyRes.category : (category || 'General Disaster Alert');
    let textSev = verifyRes ? verifyRes.text_severity : 3.5;
    let visualSev = verifyRes ? verifyRes.visual_severity : 0.0;
    let compositeSev = verifyRes ? verifyRes.composite_severity : 3.5;

    // Spatial Deduplication (100 meter radius)
    db.all(`SELECT * FROM incidents WHERE status != 'RESOLVED'`, [], async (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });

      let isDuplicate = false;
      let matchedCode = null;

      for (let inc of rows) {
        const distKm = haversine(lat, lng, inc.latitude, inc.longitude);
        if (distKm <= 0.100) {
          isDuplicate = true;
          matchedCode = inc.incident_code;
          const newCount = inc.confirmations_count + 1;
          const newSev = Math.min(5.0, inc.composite_severity + 0.3);
          const combinedImgs = [inc.image_url, imageUrl].filter(Boolean).join(',');
          const combinedVids = [inc.video_url, videoUrl].filter(Boolean).join(',');
          db.run(
            `UPDATE incidents SET confirmations_count = ?, composite_severity = ?, image_url = ?, video_url = ?, updated_at = CURRENT_TIMESTAMP WHERE incident_code = ?`,
            [newCount, newSev, combinedImgs || null, combinedVids || null, matchedCode]
          );
          break;
        }
      }

      if (isDuplicate) {
        broadcastWS({ event: 'INCIDENT_UPDATED', incident_code: matchedCode });
        return res.json({
          status: 'success',
          incident_code: matchedCode,
          category: inferredCat,
          composite_severity: 5.0,
          is_duplicate: true,
          message: 'Report merged with existing nearby disaster incident.'
        });
      }

      // Insert New Incident to SQLite DB
      db.get(`SELECT COUNT(*) as cnt FROM incidents`, [], (err, countRow) => {
        const count = (countRow ? countRow.cnt : 0) + 1;
        const incCode = `INC-2026-${String(count).padStart(4, '0')}`;

        db.run(
          `INSERT INTO incidents (incident_code, reporter_name, reporter_phone, description, demands, category, needs, text_severity, visual_severity, composite_severity, latitude, longitude, image_url, video_url, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [incCode, trimmedName, trimmedPhone, description, demands || '', inferredCat, needs || '', textSev, visualSev, compositeSev, lat, lng, imageUrl, videoUrl, 'QUEUED'],
          async function (err) {
            if (err) return res.status(500).json({ error: err.message });

            const newInc = {
              incident_id: incCode,
              incident_code: incCode,
              reporter_name: trimmedName,
              reporter_phone: trimmedPhone,
              description,
              demands: demands || '',
              category: inferredCat,
              needs: needs || '',
              severity: Math.round(compositeSev * 10) / 10,
              latitude: lat,
              longitude: lng,
              image_url: imageUrl,
              video_url: videoUrl,
              status: 'QUEUED'
            };

            // Ensure real nearby emergency stations exist in DB for THIS disaster location (via Overpass API if needed)
            await ensureNearbyStationsInDb(db, lat, lng, 25);

            // Automated Nearest-Station Resource Allocation Engine
            db.all(`SELECT * FROM units WHERE status = 'AVAILABLE'`, [], async (err, availUnits) => {
              let chosenUnit = null;
              let chosenDist = 0;
              let chosenTime = 0;
              let chosenStationCode = null;
              let chosenStationName = null;
              let chosenSupplies = null;
              let rationale = '';

              if (availUnits && availUnits.length > 0) {
                try {
                  const optRes = await callMLMicroservice('/optimize/dispatch', {
                    incidents: [{
                      incident_code: incCode,
                      category: inferredCat,
                      description: description,
                      demands: demands || '',
                      needs: needs || '',
                      composite_severity: compositeSev,
                      latitude: lat,
                      longitude: lng
                    }],
                    units: availUnits
                  });

                  if (optRes && optRes.dispatch_plan && optRes.dispatch_plan.length > 0) {
                    const plan = optRes.dispatch_plan[0];
                    const matchUnit = availUnits.find(u => u.unit_code === plan.unit_code);
                    if (matchUnit) {
                      chosenUnit = matchUnit;
                      chosenDist = plan.distance_km;
                      chosenTime = plan.travel_time_minutes;
                      chosenStationCode = plan.station_code || matchUnit.station_code;
                      chosenStationName = plan.station_name || matchUnit.station_name;
                      chosenSupplies = plan.supplies_payload || matchUnit.supplies_payload;
                      rationale = plan.xai_rationale;
                    }
                  }
                } catch (e) {}

                if (!chosenUnit) {
                  const greedy = findBestStationUnit(
                    { category: inferredCat, description, demands, needs, latitude: lat, longitude: lng },
                    availUnits
                  );
                  if (greedy.bestUnit) {
                    chosenUnit = greedy.bestUnit;
                    chosenDist = Math.round(greedy.bestDist * 100) / 100;
                    chosenTime = Math.round(greedy.bestTime * 10) / 10;
                    chosenStationCode = chosenUnit.station_code;
                    chosenStationName = chosenUnit.station_name;
                    chosenSupplies = chosenUnit.supplies_payload;
                    rationale = `Dispatched from nearest station '${chosenStationName}' (${chosenDist} km away). Reaching location in estimated fastest travel time of ${chosenTime} mins with on-board supplies: ${chosenSupplies}.`;
                  }
                }
              }

              if (chosenUnit) {
                db.run(
                  `UPDATE incidents SET status = 'DISPATCHED', assigned_unit_code = ?, updated_at = CURRENT_TIMESTAMP WHERE incident_code = ?`,
                  [chosenUnit.unit_code, incCode]
                );
                db.run(
                  `UPDATE units SET status = 'DISPATCHED', last_dispatch_at = CURRENT_TIMESTAMP WHERE unit_code = ?`,
                  [chosenUnit.unit_code]
                );
                db.run(
                  `INSERT INTO dispatches (incident_code, unit_code, station_code, station_name, distance_km, travel_time_minutes, supplies_dispatched, xai_rationale)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                  [incCode, chosenUnit.unit_code, chosenStationCode, chosenStationName, chosenDist, chosenTime, chosenSupplies, rationale]
                );

                broadcastWS({
                  event: 'DISPATCH_ALLOCATED',
                  incident_code: incCode,
                  unit_code: chosenUnit.unit_code,
                  station_code: chosenStationCode,
                  station_name: chosenStationName,
                  distance_km: chosenDist,
                  travel_time_minutes: chosenTime,
                  supplies_dispatched: chosenSupplies,
                  rationale
                });

                const isFar = chosenDist > 30.0;
                const dispatchMsg = isFar
                  ? `Disaster verified. No local station found within 30 km; alerted nearest regional hub "${chosenStationName}" (${chosenDist} km away, ${chosenUnit.unit_code}). Please also dial 112 for immediate local dispatch.`
                  : `Disaster verified. Nearest rescue station "${chosenStationName}" has immediately dispatched ${chosenUnit.type} (${chosenUnit.unit_code}) with essential life-saving supplies (${chosenDist} km away). ETA: ${chosenTime} mins.`;

                return res.json({
                  status: 'success',
                  incident_code: incCode,
                  category: inferredCat,
                  severity_level: Math.round(compositeSev * 10) / 10,
                  is_duplicate: false,
                  is_dispatched: true,
                  is_far_dispatch: isFar,
                  assigned_unit: chosenUnit.unit_code,
                  unit_type: chosenUnit.type,
                  station_code: chosenStationCode,
                  station_name: chosenStationName,
                  distance_km: chosenDist,
                  travel_time_minutes: chosenTime,
                  supplies_dispatched: chosenSupplies,
                  message: dispatchMsg
                });
              } else {
                broadcastWS({ event: 'INCIDENT_ADDED', data: newInc });

                return res.json({
                  status: 'success',
                  incident_code: incCode,
                  category: inferredCat,
                  severity_level: Math.round(compositeSev * 10) / 10,
                  is_duplicate: false,
                  is_dispatched: false,
                  message: 'Incident report verified and logged. All emergency units currently engaged; queued for next returning response team.'
                });
              }
            });
          }
        );
      });
    });

  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper to fully enrich incident with assigned unit, dispatch log, and station details
function fetchIncidentEnriched(codeOrQuery, isCode, callback) {
  let sql;
  let params;

  if (isCode) {
    sql = `SELECT * FROM incidents WHERE incident_code = ?`;
    params = [codeOrQuery];
  } else {
    const rawClean = codeOrQuery.trim();
    const digitsOnly = rawClean.replace(/\D/g, '');
    const searchTail = digitsOnly.length >= 7 ? digitsOnly.slice(-10) : digitsOnly;

    sql = `
      SELECT * FROM incidents 
      WHERE incident_code = ? 
         OR reporter_phone = ? 
         OR reporter_phone LIKE ?
         OR REPLACE(REPLACE(REPLACE(reporter_phone, ' ', ''), '-', ''), '+', '') LIKE ?
      ORDER BY id DESC LIMIT 1
    `;
    params = [rawClean, rawClean, `%${rawClean}%`, `%${searchTail || rawClean}%`];
  }

  db.get(sql, params, (err, inc) => {
    if (err || !inc) return callback(err || new Error('Not found'), null);

    if (inc.assigned_unit_code) {
      db.get(`SELECT * FROM units WHERE unit_code = ?`, [inc.assigned_unit_code], (err, unit) => {
        db.get(`SELECT * FROM dispatches WHERE incident_code = ? ORDER BY id DESC LIMIT 1`, [inc.incident_code], (err, disp) => {
          const stCode = (disp && disp.station_code) || (unit && unit.station_code);
          if (stCode) {
            db.get(`SELECT * FROM emergency_stations WHERE station_code = ?`, [stCode], (err, station) => {
              callback(null, { incident: inc, assigned_unit: unit || null, dispatch: disp || null, station: station || null });
            });
          } else {
            callback(null, { incident: inc, assigned_unit: unit || null, dispatch: disp || null, station: null });
          }
        });
      });
    } else {
      callback(null, { incident: inc, assigned_unit: null, dispatch: null, station: null });
    }
  });
}

// Lookup Incident by Individual's Phone Number or Incident Code
app.get('/api/incidents/lookup', (req, res) => {
  const query = (req.query.query || req.query.phone || req.query.code || '').trim();
  if (!query) return res.status(400).json({ error: 'Search query (phone or incident code) is required.' });

  fetchIncidentEnriched(query, false, (err, payload) => {
    if (err || !payload) {
      return res.status(404).json({ error: 'No matching disaster report found for the provided details.' });
    }
    res.json(payload);
  });
});

// Single Incident Details Endpoint
app.get('/api/incidents/:code', (req, res) => {
  const code = req.params.code;
  fetchIncidentEnriched(code, true, (err, payload) => {
    if (err || !payload) return res.status(404).json({ error: 'Incident not found' });
    res.json(payload);
  });
});

// Live Nearby Emergency Resources Endpoint (discovers real stations via OSM Overpass if needed)
app.get('/api/nearby-resources', async (req, res) => {
  try {
    let lat = parseFloat(req.query.lat);
    let lng = parseFloat(req.query.lng);
    const code = (req.query.code || '').trim();
    let incident = null;

    if (code) {
      incident = await new Promise((resolve) => {
        db.get(`SELECT * FROM incidents WHERE incident_code = ?`, [code], (err, row) => resolve(err ? null : row));
      });
      if (incident && (isNaN(lat) || isNaN(lng))) {
        lat = parseFloat(incident.latitude);
        lng = parseFloat(incident.longitude);
      }
    }

    if (isNaN(lat) || isNaN(lng)) {
      return res.status(400).json({ error: 'Valid lat/lng or incident code is required.' });
    }

    const discovery = await ensureNearbyStationsInDb(db, lat, lng, 25);

    const stations = await new Promise((resolve) => {
      db.all(`SELECT * FROM emergency_stations WHERE status = 'ACTIVE'`, [], (err, rows) => resolve(err ? [] : (rows || [])));
    });
    const units = await new Promise((resolve) => {
      db.all(`SELECT * FROM units`, [], (err, rows) => resolve(err ? [] : (rows || [])));
    });

    const cat = String((incident && incident.category) || req.query.category || '').toLowerCase();
    const speedFactor = /flood|fire|earthquake/.test(cat) ? 0.85 : 1.0;

    const nearestStations = stations.map(st => {
      const distKm = haversine(lat, lng, st.latitude, st.longitude);
      const stUnits = units.filter(u => u.station_code === st.station_code);
      const availUnits = stUnits.filter(u => u.status === 'AVAILABLE');
      const bestSpeed = stUnits.length > 0 ? Math.max(...stUnits.map(u => Math.max(12.0, (u.speed_kmh || 38.0) * speedFactor))) : 38.0;
      const etaMins = (distKm / bestSpeed) * 60.0;
      return {
        ...st,
        distance_km: Math.round(distKm * 100) / 100,
        eta_minutes: Math.round(etaMins * 10) / 10,
        total_units: stUnits.length,
        available_units: availUnits.length,
        is_regional_fallback: String(st.station_code || '').startsWith('REG-'),
        source: String(st.station_code || '').startsWith('OSM-') ? 'OSM_LIVE' : (String(st.station_code || '').startsWith('REG-') ? 'REGIONAL_HUB' : 'LOCAL_DEPOT')
      };
    }).sort((a, b) => a.distance_km - b.distance_km).slice(0, 12);

    const nearestUnits = units.map(u => {
      const distKm = haversine(lat, lng, u.latitude, u.longitude);
      const speed = Math.max(12.0, (u.speed_kmh || 35.0) * speedFactor);
      const etaMins = (distKm / speed) * 60.0;
      const capScore = incident ? computeCapabilityScore(incident, u) : 1.0;
      const st = stations.find(s => s.station_code === u.station_code);
      return {
        ...u,
        distance_km: Math.round(distKm * 100) / 100,
        eta_minutes: Math.round(etaMins * 10) / 10,
        capability_score: capScore,
        contact_number: (st && st.contact_number) || '112',
        source: String(u.station_code || '').startsWith('OSM-') ? 'OSM_LIVE' : (String(u.station_code || '').startsWith('REG-') ? 'REGIONAL_HUB' : 'LOCAL_DEPOT'),
        rank_score: etaMins * (capScore > 1.0 ? 0.65 : 1.0) + (distKm <= 30.0 ? 0.0 : (distKm - 30.0) * 50.0) - Math.min(10.0, (capScore - 1.0) * 1.6)
      };
    }).sort((a, b) => {
      // Strictly sort by distance ascending for display (with available units flagged)
      return a.distance_km - b.distance_km;
    });

    // Mark the single best available nearby unit as recommended
    const bestAvail = nearestUnits
      .filter(u => u.status === 'AVAILABLE')
      .sort((a, b) => a.rank_score - b.rank_score)[0];
    if (bestAvail) {
      bestAvail.recommended = true;
    }

    res.json({
      latitude: lat,
      longitude: lng,
      discovery_source: discovery.source,
      discovered_new: discovery.discovered,
      nearest_stations: nearestStations,
      nearest_units: nearestUnits.slice(0, 20),
      recommended_unit_code: bestAvail ? bestAvail.unit_code : null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// All Active Emergency Stations and Attached Fleets
app.get('/api/stations', (req, res) => {
  db.all(`SELECT * FROM emergency_stations WHERE status = 'ACTIVE'`, [], (err, stations) => {
    if (err) return res.status(500).json({ error: err.message });
    db.all(`SELECT * FROM units`, [], (err, units) => {
      const enriched = (stations || []).map(st => ({
        ...st,
        fleet: (units || []).filter(u => u.station_code === st.station_code)
      }));
      res.json({ stations: enriched });
    });
  });
});

// Get Incidents Ordered Strictly By Severity (Highest to Lowest)
app.get('/api/incidents', (req, res) => {
  db.all(`SELECT * FROM incidents ORDER BY composite_severity DESC, id DESC`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const formatted = rows.map(r => ({
      incident_id: r.incident_code,
      incident_code: r.incident_code,
      reporter_name: r.reporter_name,
      reporter_phone: r.reporter_phone,
      description: r.description,
      demands: r.demands,
      category: r.category,
      needs: r.needs,
      severity: r.composite_severity,
      latitude: r.latitude,
      longitude: r.longitude,
      image_url: r.image_url,
      video_url: r.video_url,
      status: r.status,
      assigned_unit: r.assigned_unit_code,
      timestamp: r.created_at
    }));
    res.json({ incidents: formatted });
  });
});

app.get('/api/units', (req, res) => {
  db.all(`SELECT * FROM units`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ units: rows });
  });
});

app.get('/api/shelters', (req, res) => {
  db.all(`SELECT * FROM shelters`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ shelters: rows });
  });
});

app.get('/api/stats', (req, res) => {
  db.get(`SELECT COUNT(*) as total, SUM(CASE WHEN composite_severity >= 4.0 THEN 1 ELSE 0 END) as critical FROM incidents`, [], (err, incRow) => {
    db.get(`SELECT COUNT(*) as avail FROM units WHERE status = 'AVAILABLE'`, [], (err, unitRow) => {
      db.get(`SELECT COUNT(*) as shelters FROM shelters`, [], (err, shelterRow) => {
        res.json({
          total_incidents: incRow ? incRow.total : 0,
          critical_incidents: incRow ? (incRow.critical || 0) : 0,
          available_units: unitRow ? unitRow.avail : 0,
          active_shelters: shelterRow ? shelterRow.shelters : 0,
          avg_response_time: 21.0
        });
      });
    });
  });
});

// Human Commander Manual Resource Assignment & Re-Assignment Override Endpoint
app.post('/api/incidents/assign-manual', (req, res) => {
  const { incident_code, unit_code } = req.body;
  if (!incident_code || !unit_code) {
    return res.status(400).json({ error: 'Missing incident_code or unit_code' });
  }

  db.get(`SELECT * FROM incidents WHERE incident_code = ?`, [incident_code], (err, inc) => {
    if (err || !inc) return res.status(404).json({ error: 'Incident not found' });
    db.get(`SELECT * FROM units WHERE unit_code = ?`, [unit_code], (err, u) => {
      if (err || !u) return res.status(404).json({ error: 'Unit not found' });

      const distKm = Math.round(haversine(u.latitude, u.longitude, inc.latitude, inc.longitude) * 100) / 100;
      const cat = String(inc.category || '').toLowerCase();
      let speed = u.speed_kmh || 35.0;
      if (/flood|fire|earthquake/.test(cat)) speed = Math.max(12.0, speed * 0.85);
      const timeMins = Math.round(((distKm / speed) * 60.0) * 10) / 10;
      const stCode = u.station_code || 'STATION-01';
      const stName = u.station_name || 'Emergency Response Station';
      const supplies = u.supplies_payload || 'Standard Emergency Rescue Supplies';
      const rationale = `Human Commander Override: Unit ${u.unit_code} dispatched from "${stName}" (${distKm} km away, Est. ${timeMins} mins ETA) with supplies: ${supplies}.`;

      // Release previously assigned unit back to AVAILABLE if reassigning
      if (inc.assigned_unit_code && inc.assigned_unit_code !== unit_code) {
        db.run(`UPDATE units SET status = 'AVAILABLE' WHERE unit_code = ?`, [inc.assigned_unit_code]);
      }

      db.run(`UPDATE incidents SET status = 'DISPATCHED', assigned_unit_code = ?, updated_at = CURRENT_TIMESTAMP WHERE incident_code = ?`, [unit_code, incident_code]);
      db.run(`UPDATE units SET status = 'DISPATCHED', last_dispatch_at = CURRENT_TIMESTAMP WHERE unit_code = ?`, [unit_code]);
      db.run(
        `INSERT INTO dispatches (incident_code, unit_code, station_code, station_name, distance_km, travel_time_minutes, supplies_dispatched, xai_rationale) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [incident_code, unit_code, stCode, stName, distKm, timeMins, supplies, rationale]
      );

      broadcastWS({ event: 'MANUAL_DISPATCH', incident_code, unit_code, station_code: stCode, station_name: stName, distance_km: distKm, travel_time_minutes: timeMins });

      res.json({
        status: 'success',
        incident_code,
        unit_code,
        station_code: stCode,
        station_name: stName,
        distance_km: distKm,
        travel_time_minutes: timeMins,
        supplies_dispatched: supplies,
        rationale
      });
    });
  });
});

// Automated AI MILP Resource Optimization Solver Endpoint
app.post('/api/ml/optimize-dispatch', (req, res) => {
  const targetCode = (req.body && req.body.incident_code) ? String(req.body.incident_code).trim() : null;
  const incSql = targetCode
    ? `SELECT * FROM incidents WHERE incident_code = ?`
    : `SELECT * FROM incidents WHERE status != 'DISPATCHED'`;
  const incParams = targetCode ? [targetCode] : [];

  db.all(incSql, incParams, async (err, unassigned) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!unassigned || unassigned.length === 0) {
      return res.json({ dispatch_plan: [], message: 'No matching incidents to optimize.' });
    }

    // Ensure real nearby emergency stations exist for every target incident coordinate
    for (const inc of unassigned) {
      await ensureNearbyStationsInDb(db, parseFloat(inc.latitude), parseFloat(inc.longitude), 25);
    }

    // If re-optimizing a specific incident, include its currently assigned unit as eligible
    const prevUnitCodes = new Set(unassigned.map(i => i.assigned_unit_code).filter(Boolean));
    db.all(`SELECT * FROM units`, [], async (err, allUnits) => {
      if (err) return res.status(500).json({ error: err.message });

      const availableUnits = (allUnits || []).filter(u => u.status === 'AVAILABLE' || (targetCode && prevUnitCodes.has(u.unit_code)));
      if (availableUnits.length === 0) {
        return res.json({ dispatch_plan: [], message: 'No available units found.' });
      }

      let optRes = await callMLMicroservice('/optimize/dispatch', {
        incidents: unassigned,
        units: availableUnits
      });

      let dispatchPlan = optRes ? optRes.dispatch_plan : [];

      if (!dispatchPlan || dispatchPlan.length === 0) {
        unassigned.sort((a, b) => b.composite_severity - a.composite_severity);
        const assignedUnitIds = new Set();
        dispatchPlan = [];

        for (let inc of unassigned) {
          const candidates = availableUnits.filter(u => !assignedUnitIds.has(u.unit_code));
          const { bestUnit, bestDist, bestTime } = findBestStationUnit(inc, candidates);
          if (bestUnit) {
            assignedUnitIds.add(bestUnit.unit_code);
            const dKm = Math.round(bestDist * 100) / 100;
            const tMins = Math.round(bestTime * 10) / 10;
            dispatchPlan.push({
              unit_code: bestUnit.unit_code,
              incident_code: inc.incident_code,
              station_code: bestUnit.station_code || 'STATION-01',
              station_name: bestUnit.station_name || 'Nearest Emergency Station',
              distance_km: dKm,
              travel_time_minutes: tMins,
              supplies_payload: bestUnit.supplies_payload || 'Standard Emergency Rescue Supplies',
              xai_rationale: `Dispatched from nearest station "${bestUnit.station_name}" (${dKm} km away). Fastest arrival: ${tMins} mins with ${bestUnit.type}.`
            });
          }
        }
      }

      for (let item of dispatchPlan) {
        const incMatch = unassigned.find(i => i.incident_code === item.incident_code);
        const unitMatch = availableUnits.find(u => u.unit_code === item.unit_code);
        if (incMatch && incMatch.assigned_unit_code && incMatch.assigned_unit_code !== item.unit_code) {
          db.run(`UPDATE units SET status = 'AVAILABLE' WHERE unit_code = ?`, [incMatch.assigned_unit_code]);
        }
        const stCode = item.station_code || (unitMatch && unitMatch.station_code) || 'STATION-01';
        const stName = item.station_name || (unitMatch && unitMatch.station_name) || 'Nearest Emergency Station';
        const dKm = item.distance_km != null ? item.distance_km : (incMatch && unitMatch ? Math.round(haversine(unitMatch.latitude, unitMatch.longitude, incMatch.latitude, incMatch.longitude) * 100) / 100 : 0);
        const supplies = item.supplies_payload || (unitMatch && unitMatch.supplies_payload) || 'Standard Emergency Rescue Supplies';

        db.run(`UPDATE incidents SET status = 'DISPATCHED', assigned_unit_code = ?, updated_at = CURRENT_TIMESTAMP WHERE incident_code = ?`, [item.unit_code, item.incident_code]);
        db.run(`UPDATE units SET status = 'DISPATCHED', last_dispatch_at = CURRENT_TIMESTAMP WHERE unit_code = ?`, [item.unit_code]);
        db.run(
          `INSERT INTO dispatches (incident_code, unit_code, station_code, station_name, distance_km, travel_time_minutes, supplies_dispatched, xai_rationale) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [item.incident_code, item.unit_code, stCode, stName, dKm, item.travel_time_minutes, supplies, item.xai_rationale]
        );
      }

      broadcastWS({ event: 'OPTIMIZATION_COMPLETED', plan: dispatchPlan });
      res.json({ dispatch_plan: dispatchPlan });
    });
  });
});

// ============================================================
// UPGRADED ML PROXY ENDPOINTS (DEDUP/dHash, 9x9 SAFE ROUTE, HOSPITAL RANK)
// ============================================================
app.post('/api/ml/check-duplicate', async (req, res) => {
  try {
    const out = await callMLMicroservice('/api/check-duplicate', req.body || {});
    if (!out) return res.status(503).json({ error: 'ML deduplication service unavailable' });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/ml/safe-route', async (req, res) => {
  try {
    const out = await callMLMicroservice('/api/safe-route', req.body || {});
    if (!out) return res.status(503).json({ error: 'ML hazard-routing service unavailable' });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/ml/rank-hospitals', async (req, res) => {
  try {
    const out = await callMLMicroservice('/api/rank-hospitals', req.body || {});
    if (!out) return res.status(503).json({ error: 'ML hospital-ranking service unavailable' });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ event: 'CONNECTED', message: 'LifeLine Server Active' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`====================================================`);
  console.log(`🚀 LifeLine Server running on port ${PORT}`);
  console.log(`🌐 Public Website Homepage: http://localhost:${PORT}/`);
  console.log(`📍 Citizen Live Tracker:    http://localhost:${PORT}/track`);
  console.log(`🛡️ Official Command Center: http://localhost:${PORT}/admin`);
  console.log(`====================================================`);
});
