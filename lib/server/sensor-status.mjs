export function currentSensor(sensor, now = Date.now()) {
  if (!sensor.lastSyncAt) {
    return sensor.status === "OFFLINE" ? sensor : { ...sensor, status: "OFFLINE" };
  }
  const age = Math.max(0, now - sensor.lastSyncAt);
  const status = age > 360_000 ? "OFFLINE" : "ONLINE";
  return { ...sensor, status };
}

export function hasGpsPosition(sensor) {
  return sensor.gpsSource === "gnss" && Number.isFinite(sensor.lastGpsAt) && sensor.lastGpsAt > 0 &&
    Number.isFinite(sensor.lat) && Number.isFinite(sensor.lng);
}
