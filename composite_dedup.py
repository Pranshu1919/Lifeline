"""
LifeLine Upgraded Composite Incident Deduplication + 64-bit Perceptual dHash Guard
Learned from LifeLine_2.0 (Eq. S = alpha*T + beta*I + gamma*G + Event-Type Guard)
and enhanced with true 64-bit difference perceptual hashing (dHash) so resized,
recompressed, or mildly edited duplicate disaster photos are caught reliably.
"""
from __future__ import annotations
import math
import re
import time
from typing import Any, Dict, List, Optional, Tuple
from PIL import Image
import numpy as np

def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = (math.sin(dlat / 2.0) ** 2 +
         math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) *
         math.sin(dlon / 2.0) ** 2)
    return r * 2.0 * math.atan2(math.sqrt(max(0.0, a)), math.sqrt(max(0.0, 1.0 - a)))

def compute_dhash(image_or_path: Any, hash_size: int = 8) -> str:
    """Computes a 64-bit horizontal difference perceptual hash (16 hex chars)."""
    img = image_or_path if isinstance(image_or_path, Image.Image) else Image.open(image_or_path)
    gray = img.convert('L').resize((hash_size + 1, hash_size), Image.Resampling.BILINEAR)
    arr = np.asarray(gray, dtype=np.int16)
    bits = (arr[:, 1:] > arr[:, :-1]).flatten()
    val = 0
    for b in bits:
        val = (val << 1) | int(b)
    return f'{val:0{hash_size * hash_size // 4}x}'

def dhash_similarity(h1: str, h2: str) -> float:
    """Normalized perceptual similarity in [0, 1] from 64-bit Hamming distance."""
    if not h1 or not h2 or len(h1) != len(h2):
        return 0.0
    try:
        xor = int(h1, 16) ^ int(h2, 16)
        dist = xor.bit_count()
        total_bits = len(h1) * 4
        return round(max(0.0, 1.0 - (dist / total_bits)), 4)
    except ValueError:
        return 0.0

_STOPWORDS = {
    'the', 'a', 'an', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
    'is', 'are', 'was', 'were', 'be', 'been', 'this', 'that', 'it', 'from', 'by',
    'as', 'we', 'our', 'us', 'here', 'there', 'near', 'has', 'have', 'had', 'not',
}

def _tokenize(text: str) -> List[str]:
    clean = re.sub(r'https?://\S+|www\.\S+|@\w+', ' ', str(text or '').lower())
    return [w for w in re.findall(r'[a-z0-9]+', clean) if len(w) > 1 and w not in _STOPWORDS]

def text_similarity(t1: str, t2: str) -> float:
    """Blends token Jaccard and IDF-free cosine TF similarity in [0, 1]."""
    w1, w2 = _tokenize(t1), _tokenize(t2)
    if not w1 or not w2:
        return 0.0
    s1, s2 = set(w1), set(w2)
    jaccard = len(s1 & s2) / max(1, len(s1 | s2))
    vocab = s1 | s2
    v1 = np.array([w1.count(tok) for tok in vocab], dtype=np.float32)
    v2 = np.array([w2.count(tok) for tok in vocab], dtype=np.float32)
    denom = float(np.linalg.norm(v1) * np.linalg.norm(v2))
    cos = float(np.dot(v1, v2) / denom) if denom > 1e-8 else 0.0
    return round(0.45 * jaccard + 0.55 * cos, 4)

def geo_similarity(lat1: float, lon1: float, lat2: float, lon2: float, max_radius_km: float = 5.0) -> Tuple[float, float]:
    dist_km = haversine_km(lat1, lon1, lat2, lon2)
    if dist_km >= max_radius_km:
        return 0.0, round(dist_km, 3)
    return round(max(0.0, 1.0 - dist_km / max_radius_km), 4), round(dist_km, 3)

class CompositeIncidentDeduplicator:
    """
    Composite duplicate & recycled-photo detector:
      S = alpha * T + beta * I + gamma * G
      is_duplicate iff S >= threshold AND event_type matches (event-type guard).
    Also flags exact/near-duplicate recycled photos across *distant* locations (dHash >= 0.90, dist > 20 km)!
    """
    def __init__(self, alpha: float = 0.40, beta: float = 0.30, gamma: float = 0.30,
                 threshold: float = 0.62, max_radius_km: float = 5.0):
        self.alpha = alpha
        self.beta = beta
        self.gamma = gamma
        self.threshold = threshold
        self.max_radius_km = max_radius_km

    def evaluate(self, report: Dict[str, Any], incident: Dict[str, Any]) -> Dict[str, Any]:
        t_sim = text_similarity(report.get('description', ''), incident.get('description', ''))
        h1 = report.get('dhash', '')
        h2 = incident.get('dhash', '')
        r_type = str(report.get('disaster_type', '')).strip().lower()
        i_type = str(incident.get('disaster_type', '')).strip().lower()
        type_match = (not r_type or not i_type or r_type == i_type)

        if h1 and h2:
            i_sim = dhash_similarity(h1, h2)
            a, b, g = self.alpha, self.beta, self.gamma
        else:
            i_sim = 0.0
            norm = max(1e-6, self.alpha + self.gamma)
            a, b, g = self.alpha / norm, 0.0, self.gamma / norm

        g_sim, dist_km = geo_similarity(
            float(report.get('latitude', 0.0)), float(report.get('longitude', 0.0)),
            float(incident.get('latitude', 0.0)), float(incident.get('longitude', 0.0)),
            self.max_radius_km
        )
        score = round(a * t_sim + b * i_sim + g * g_sim, 4)
        is_duplicate = bool(score >= self.threshold and type_match)
        recycled_photo_alert = bool(h1 and h2 and i_sim >= 0.90 and dist_km > 20.0)

        return {
            'composite_score': score,
            'text_similarity': t_sim,
            'image_similarity': i_sim,
            'geo_similarity': g_sim,
            'distance_km': dist_km,
            'type_match': type_match,
            'is_duplicate': is_duplicate,
            'recycled_photo_alert': recycled_photo_alert,
            'threshold': self.threshold,
        }

    def find_best_match(self, report: Dict[str, Any], incidents: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        best = None
        best_s = -1.0
        for inc in incidents:
            ev = self.evaluate(report, inc)
            if ev['is_duplicate'] and ev['composite_score'] > best_s:
                best_s = ev['composite_score']
                best = {'incident_id': inc.get('id'), 'evaluation': ev}
        return best

def self_test() -> Dict[str, Any]:
    dedup = CompositeIncidentDeduplicator()
    # Build two synthetic images (same scene resized vs. different scene)
    rng = np.random.default_rng(42)
    base_arr = (rng.random((64, 64, 3)) * 255).astype(np.uint8)
    img1 = Image.fromarray(base_arr)
    img1_resized = img1.resize((48, 48), Image.Resampling.BILINEAR)
    img2 = Image.fromarray(np.flipud(base_arr))
    h1, h1r, h2 = compute_dhash(img1), compute_dhash(img1_resized), compute_dhash(img2)

    inc = {'id': 1, 'description': 'Flood water trapped elderly family near market road', 'disaster_type': 'flood', 'latitude': 28.6700, 'longitude': 77.4500, 'dhash': h1}
    r_dup = {'description': 'Elderly family trapped in flood water near market road', 'disaster_type': 'flood', 'latitude': 28.6710, 'longitude': 77.4510, 'dhash': h1r}
    r_diff_type = {'description': 'Elderly family trapped near market road fire smoke', 'disaster_type': 'fire', 'latitude': 28.6702, 'longitude': 77.4502, 'dhash': h2}
    r_recycled = {'description': 'Massive flood near Mumbai station today', 'disaster_type': 'flood', 'latitude': 19.0760, 'longitude': 72.8777, 'dhash': h1r}

    t0 = time.perf_counter()
    res_dup = dedup.evaluate(r_dup, inc)
    res_guard = dedup.evaluate(r_diff_type, inc)
    res_rec = dedup.evaluate(r_recycled, inc)
    dt_ms = (time.perf_counter() - t0) * 1000.0 / 3.0

    assert res_dup['is_duplicate'] is True, f'Expected duplicate: {res_dup}'
    assert res_guard['is_duplicate'] is False, f'Event-type guard failed: {res_guard}'
    assert res_rec['is_duplicate'] is False and res_rec['recycled_photo_alert'] is True, f'Recycled check failed: {res_rec}'
    return {
        'dup_score': res_dup['composite_score'],
        'dup_dhash_sim': res_dup['image_similarity'],
        'guard_blocked': not res_guard['is_duplicate'],
        'recycled_alert': res_rec['recycled_photo_alert'],
        'avg_eval_ms': round(dt_ms, 4),
    }

if __name__ == '__main__':
    print('composite_dedup self_test PASS:', self_test())
