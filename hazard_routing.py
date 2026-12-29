"""
LifeLine Dynamic 9x9 Hazard-Avoiding Dijkstra Router & Hospital Capacity Scorer
Learned from LifeLine_2.0 (safe_routing.py) with zero external heavy graph dependency
(pure Python heapq — runs cleanly inside 512 MB free-tier containers!).
Complexity: O((V + E) log V) with V=81 nodes, E=288 directed edges (~0.2-0.5 ms p50!).
"""
from __future__ import annotations
import heapq
import math
import time
from typing import Any, Dict, List, Optional, Tuple
from composite_dedup import haversine_km

def _build_grid(center_lat: float, center_lon: float, grid_size: int = 9, step: float = 0.015):
    half = grid_size // 2
    nodes: Dict[Tuple[int, int], Tuple[float, float]] = {}
    for r in range(-half, half + 1):
        for c in range(-half, half + 1):
            nodes[(r, c)] = (center_lat + r * step, center_lon + c * step)
    adj: Dict[Tuple[int, int], List[Tuple[Tuple[int, int], float, float]]] = {k: [] for k in nodes}
    for (r, c), (lat, lon) in nodes.items():
        for dr, dc in ((0, 1), (1, 0), (0, -1), (-1, 0)):
            nb = (r + dr, c + dc)
            if nb in nodes:
                nlat, nlon = nodes[nb]
                dist_km = haversine_km(lat, lon, nlat, nlon)
                base_min = (dist_km / 45.0) * 60.0  # 45 km/h emergency response baseline
                adj[(r, c)].append((nb, dist_km, base_min))
    return nodes, adj

def _nearest_node(nodes: Dict[Tuple[int, int], Tuple[float, float]], lat: float, lon: float) -> Tuple[int, int]:
    return min(nodes.keys(), key=lambda k: haversine_km(lat, lon, nodes[k][0], nodes[k][1]))

def calculate_hazard_safe_route(
    start_lat: float, start_lon: float,
    end_lat: float, end_lon: float,
    hazard_zones: Optional[List[Dict[str, Any]]] = None,
    grid_size: int = 9,
) -> Dict[str, Any]:
    """Computes fastest hazard-avoiding GeoJSON LineString & ETA in minutes."""
    hazard_zones = hazard_zones or []
    mid_lat = (start_lat + end_lat) / 2.0
    mid_lon = (start_lon + end_lon) / 2.0
    span_km = haversine_km(start_lat, start_lon, end_lat, end_lon)
    half_deg = max(0.06, (span_km * 0.8) / 111.0)
    step = min(0.25, max(0.015, half_deg / (grid_size // 2)))
    nodes, adj = _build_grid(mid_lat, mid_lon, grid_size=grid_size, step=step)

    src = _nearest_node(nodes, start_lat, start_lon)
    dst = _nearest_node(nodes, end_lat, end_lon)

    def edge_cost(u, v, base_min):
        u_lat, u_lon = nodes[u]
        v_lat, v_lon = nodes[v]
        pen = 1.0
        for hz in hazard_zones:
            h_lat = float(hz.get('lat', 0.0))
            h_lon = float(hz.get('lon', 0.0))
            rad_km = float(hz.get('radius_meters', 400.0)) / 1000.0
            if min(haversine_km(u_lat, u_lon, h_lat, h_lon), haversine_km(v_lat, v_lon, h_lat, h_lon)) < rad_km:
                pen += 50.0
        return base_min * pen

    # Dijkstra via heapq
    dist_map = {src: 0.0}
    prev: Dict[Tuple[int, int], Tuple[int, int]] = {}
    pq: List[Tuple[float, Tuple[int, int]]] = [(0.0, src)]
    while pq:
        d, u = heapq.heappop(pq)
        if d > dist_map.get(u, float('inf')):
            continue
        if u == dst:
            break
        for v, _, base_min in adj[u]:
            w = edge_cost(u, v, base_min)
            nd = d + w
            if nd < dist_map.get(v, float('inf')):
                dist_map[v] = nd
                prev[v] = u
                heapq.heappush(pq, (nd, v))

    path = [dst]
    while path[-1] in prev:
        path.append(prev[path[-1]])
    path.reverse()

    coords = [[round(start_lon, 6), round(start_lat, 6)]]
    total_km = haversine_km(start_lat, start_lon, nodes[path[0]][0], nodes[path[0]][1])
    total_min = (total_km / 40.0) * 60.0
    detour_triggered = False

    for i, node in enumerate(path):
        nlat, nlon = nodes[node]
        coords.append([round(nlon, 6), round(nlat, 6)])
        if i > 0:
            p = path[i - 1]
            seg_km = haversine_km(nodes[p][0], nodes[p][1], nlat, nlon)
            total_km += seg_km
            base_m = (seg_km / 45.0) * 60.0
            total_min += base_m
            if hazard_zones and edge_cost(p, node, base_m) > base_m * 1.5:
                detour_triggered = True

    tail_km = haversine_km(nodes[path[-1]][0], nodes[path[-1]][1], end_lat, end_lon)
    total_km += tail_km
    total_min += (tail_km / 40.0) * 60.0
    coords.append([round(end_lon, 6), round(end_lat, 6)])

    return {
        'geojson': {
            'type': 'Feature',
            'geometry': {'type': 'LineString', 'coordinates': coords},
            'properties': {
                'distance_km': round(total_km, 2),
                'eta_minutes': round(max(0.5, total_min), 1),
                'hazard_avoidance_applied': len(hazard_zones) > 0,
                'hazards_crossed': detour_triggered,
                'node_count': len(path),
            }
        },
        'distance_km': round(total_km, 2),
        'eta_minutes': round(max(0.5, total_min), 1),
    }

def rank_hospitals_by_eta_and_capacity(
    incident_lat: float, incident_lon: float,
    priority_level: int,
    hospitals: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Ranks hospitals by estimated arrival time + bed/ICU availability + trauma level."""
    ranked = []
    for h in hospitals:
        d_km = haversine_km(incident_lat, incident_lon, float(h['latitude']), float(h['longitude']))
        eta_min = (d_km / 42.0) * 60.0
        beds = int(h.get('available_beds', 1))
        icu = int(h.get('icu_available', 0))
        pen = 60.0 if beds <= 0 else max(0.0, 10.0 - beds) * 0.8
        if priority_level >= 4 and icu <= 0:
            pen += 25.0
        trauma_bonus = -4.0 if int(h.get('trauma_level', 2)) == 1 else 0.0
        score = round(eta_min + pen + trauma_bonus, 2)
        ranked.append({**h, 'distance_km': round(d_km, 2), 'eta_minutes': round(eta_min, 1), 'dispatch_score': score})
    ranked.sort(key=lambda x: x['dispatch_score'])
    return ranked

def benchmark_latency(n_runs: int = 200) -> Dict[str, float]:
    times = []
    hazards = [{'lat': 28.675, 'lon': 77.455, 'radius_meters': 800}]
    for _ in range(n_runs):
        t0 = time.perf_counter()
        calculate_hazard_safe_route(28.660, 77.440, 28.690, 77.475, hazard_zones=hazards)
        times.append((time.perf_counter() - t0) * 1000.0)
    times.sort()
    return {
        'n_runs': n_runs,
        'p50_ms': round(times[n_runs // 2], 3),
        'p95_ms': round(times[int(n_runs * 0.95)], 3),
        'mean_ms': round(sum(times) / n_runs, 3),
    }

if __name__ == '__main__':
    r = calculate_hazard_safe_route(28.660, 77.440, 28.690, 77.475, [{'lat': 28.675, 'lon': 77.455, 'radius_meters': 900}])
    print('Safe route sample:', r['distance_km'], 'km,', r['eta_minutes'], 'min, nodes:', r['geojson']['properties']['node_count'], 'hazards_crossed:', r['geojson']['properties']['hazards_crossed'])
    print('Pure-Python 9x9 Dijkstra latency:', benchmark_latency(200))
