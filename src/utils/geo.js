const EARTH_RADIUS_KM = 6371;

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Estimate ETA in seconds given distance in km and optional speed in km/h.
 * Defaults to 25 km/h average city delivery speed, clamped to a minimum of 30s if > 0m.
 */
function estimateEtaSeconds(distanceKm, speedKmh = 25) {
  const effectiveSpeed = speedKmh > 3 ? speedKmh : 25;
  const seconds = Math.round((distanceKm / effectiveSpeed) * 3600);
  return Math.max(30, seconds);
}

module.exports = { haversineKm, estimateEtaSeconds };
