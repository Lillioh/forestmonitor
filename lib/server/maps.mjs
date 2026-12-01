import { open, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { resolve } from "node:path";
import { PMTiles, TileType, bytesToHeader } from "pmtiles";

export const defaultMapPath = "public/maps/mapawa_malasag.pmtiles";
const defaultSatellitePath = "public/maps/sentinel2-butuan-davao.pmtiles";
const defaultFieldPath = "public/maps/sentinel2-field-test.pmtiles";
export function mapPath() { return resolve(process.env.FOREST_MAP_ARCHIVE || defaultMapPath); }
function satellitePath() { return resolve(process.env.FOREST_SATELLITE_ARCHIVE || defaultSatellitePath); }

async function readMapArchive(path) {
  const info = await stat(path);
  const reader = new PMTiles({
    getKey: () => path,
    async getBytes(offset, length) {
      const file = await open(path, "r");
      try {
        const bytes = Buffer.alloc(Math.min(length, info.size - offset));
        const read = await file.read(bytes, 0, bytes.length, offset);
        return { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + read.bytesRead) };
      } finally { await file.close(); }
    },
  });
  const header = await reader.getHeader();
  if (header.specVersion !== 3 || header.minZoom > header.maxZoom) throw new Error("Invalid PMTiles map archive.");
  return { reader, header, bytes: info.size };
}

function covers(outer, inner) {
  return outer.minLon <= inner.minLon && outer.minLat <= inner.minLat &&
    outer.maxLon >= inner.maxLon && outer.maxLat >= inner.maxLat;
}

async function fieldInfo(regional, vector) {
  try {
    const { reader, header } = await readMapArchive(resolve(defaultFieldPath));
    if (header.tileType !== TileType.Jpeg || header.maxZoom <= regional.maxZoom ||
      !covers(regional, header) || !covers(vector, header)) return undefined;
    const metadata = await reader.getMetadata();
    if (metadata.role !== "field-detail" || metadata.source_layer !== "s2cloudless_3857" ||
      metadata.capture_period !== "2016-2017" || metadata.ground_resolution_m !== "10") return undefined;
    return {
      archiveUrl: "/api/maps/satellite/field",
      bounds: [header.minLon, header.minLat, header.maxLon, header.maxLat],
      maxZoom: header.maxZoom,
    };
  } catch {
    return undefined;
  }
}

async function satelliteInfo(vector) {
  try {
    const { reader, header } = await readMapArchive(satellitePath());
    if (header.tileType !== TileType.Jpeg || header.minZoom > vector.minZoom || !covers(header, vector)) return undefined;
    const metadata = await reader.getMetadata();
    if (metadata.source_layer !== "s2cloudless_3857" || metadata.capture_period !== "2016-2017") return undefined;
    return { archiveUrl: "/api/maps/satellite", capturePeriod: metadata.capture_period, maxZoom: header.maxZoom, field: await fieldInfo(header, vector) };
  } catch {
    return undefined;
  }
}

export async function mapInfo() {
  try {
    const { reader, header, bytes } = await readMapArchive(mapPath());
    if (header.tileType !== TileType.Mvt) throw new Error("Unsupported archive. Expected a vector PMTiles v3 basemap.");
    const metadata = await reader.getMetadata();
    const layerNames = (metadata.vector_layers || []).map((layer) => layer.id);
    if (!["earth", "roads", "water"].every((layer) => layerNames.includes(layer))) throw new Error("This archive does not use the supported Protomaps basemap schema.");
    return { available: true, bytes, minZoom: header.minZoom, maxZoom: header.maxZoom, bounds: [header.minLon, header.minLat, header.maxLon, header.maxLat], dataVersion: String(metadata.version || "unknown"), dataDate: String(metadata["planetiler:osm:osmosisreplicationtime"] || metadata.extractedAt || "unknown"), archiveUrl: "/api/maps/archive", satellite: await satelliteInfo(header) };
  } catch (error) {
    if (error.code === "ENOENT") return { available: false, reason: "The local geographic map package has not been installed on this device." };
    return { available: false, reason: "The local map package could not be read. Ask the administrator to verify it." };
  }
}

export function parseRange(value, size) {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) throw new Error("Invalid byte range.");
  let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] ? (match[2] ? Math.min(size - 1, Number(match[2])) : size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start || (!match[1] && Number(match[2]) === 0)) throw new Error("Unsatisfiable byte range.");
  start = Math.trunc(start);
  return { start, end };
}

export async function serveArchive(request, head = false, layer = "vector") {
  const path = layer === "field" ? resolve(defaultFieldPath) : layer === "satellite" ? satellitePath() : mapPath();
  let info;
  try { info = await stat(path); } catch { return new Response("Map package unavailable.", { status: 404 }); }
  const etag = `"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
  const headers = { "Content-Type": "application/vnd.pmtiles", "Accept-Ranges": "bytes", "Cache-Control": "private, no-cache, no-transform", "Content-Encoding": "identity", ETag: etag, "X-Content-Type-Options": "nosniff" };
  if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  let range;
  try { range = parseRange(request.headers.get("range"), info.size); }
  catch { return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${info.size}` } }); }
  if (!range && !head) return new Response("A byte range is required.", { status: 400, headers });
  const start = range?.start ?? 0;
  const end = range?.end ?? info.size - 1;
  if (!head && end - start + 1 > 4 * 1024 * 1024) return new Response("Range exceeds the 4 MB request limit.", { status: 413, headers });
  const body = head ? null : Readable.toWeb(createReadStream(path, { start, end, signal: request.signal }));
  return new Response(body, { status: range ? 206 : 200, headers: { ...headers, "Content-Length": String(end - start + 1), ...(range ? { "Content-Range": `bytes ${start}-${end}/${info.size}` } : {}) } });
}

// Used by tests and preparation checks without decoding the entire archive.
export { bytesToHeader };
