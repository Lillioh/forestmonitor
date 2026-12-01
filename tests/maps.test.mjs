import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join, sep, basename } from "node:path";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { PMTiles, TileType, zxyToTileId } from "pmtiles";
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import { offlineStyle } from "../lib/maps/style.ts";
import { createRegionalArchive, extractRegion } from "../lib/maps/archive-builder.mjs";
import { mapInfo, parseRange, serveArchive } from "../lib/server/maps.mjs";

// Windows can virtualize OS temp paths and disallow atomic renames there.
// Keep this filesystem integration test inside the writable project cache.
const testRoot = resolve(".cache");
mkdirSync(testRoot, { recursive: true });
const directory = mkdtempSync(join(testRoot, "forest-monitor-maps-"));
const originalArchive = process.env.FOREST_MAP_ARCHIVE;
const synthetic = createRegionalArchive([
  { id: zxyToTileId(1, 0, 0), data: gzipSync(Buffer.from("tile one")) },
  { id: zxyToTileId(1, 0, 1), data: gzipSync(Buffer.from("tile two")) },
  { id: zxyToTileId(1, 1, 1), data: gzipSync(Buffer.from("tile one")) },
], { version: "test", vector_layers: ["earth", "roads", "water"].map((id) => ({ id })) }, [-180, -85, 180, 85], 1, 1);
const path = join(directory, "test.pmtiles");
writeFileSync(path, synthetic);
function source(bytes) {
  const key = "test-" + createHash("sha256").update(bytes).digest("hex");
  return {
    getKey: () => key,
    getBytes: async (offset, length) => ({ data: Uint8Array.from(bytes.subarray(offset, offset + length)).buffer }),
  };
}
after(() => {
  if (originalArchive === undefined) delete process.env.FOREST_MAP_ARCHIVE; else process.env.FOREST_MAP_ARCHIVE = originalArchive;
  const absolute = resolve(directory);
  assert.ok(absolute.startsWith(testRoot + sep) && basename(absolute).startsWith("forest-monitor-maps-"));
  rmSync(absolute, { recursive: true, force: true });
});

test("regional writer round-trips independently through the official PMTiles reader, including deduplicated and missing tiles", async () => {
  const archive = new PMTiles(source(synthetic));
  const header = await archive.getHeader();
  assert.equal(header.specVersion, 3);
  assert.equal(header.numTileEntries, 3);
  assert.equal(header.numTileContents, 2);
  assert.equal((await archive.getMetadata()).version, "test");
  assert.equal(Buffer.from((await archive.getZxy(1, 0, 0)).data).toString(), "tile one");
  assert.equal(Buffer.from((await archive.getZxy(1, 0, 1)).data).toString(), "tile two");
  assert.equal(Buffer.from((await archive.getZxy(1, 1, 1)).data).toString(), "tile one");
  assert.equal(await archive.getZxy(1, 1, 0), undefined);
  assert.equal(await archive.getZxy(2, 0, 0), undefined);
});

test("range parser rejects malformed, multipart and out-of-bounds requests", () => {
  assert.deepEqual(parseRange("bytes=0-126", 200), { start: 0, end: 126 });
  assert.deepEqual(parseRange("bytes=100-", 200), { start: 100, end: 199 });
  assert.deepEqual(parseRange("bytes=-50", 200), { start: 150, end: 199 });
  assert.deepEqual(parseRange("bytes=190-999", 200), { start: 190, end: 199 });
  for (const range of ["bytes=200-", "bytes=2-1", "bytes=0-1,3-4", "bytes=-0", "items=1-2", "bytes=-", "bytes=999999999999999999-"]) assert.throws(() => parseRange(range, 200));
});

test("archive API streams exact 206 bytes, HEAD, ETag and failure responses", async () => {
  process.env.FOREST_MAP_ARCHIVE = path;
  const info = await mapInfo();
  assert.equal(info.available, true);
  const request = (headers = {}) => new Request("http://outpost.local/api/maps/archive", { headers });
  const response = await serveArchive(request({ Range: "bytes=0-126" }));
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), `bytes 0-126/${synthetic.length}`);
  assert.equal(response.headers.get("content-encoding"), "identity");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), synthetic.subarray(0, 127));
  const head = await serveArchive(request(), true);
  assert.equal(head.status, 200); assert.equal(await head.text(), "");
  assert.equal(Number(head.headers.get("content-length")), synthetic.length);
  assert.equal((await serveArchive(request({ "If-None-Match": head.headers.get("etag") }))).status, 304);
  assert.equal((await serveArchive(request())).status, 400);
  assert.equal((await serveArchive(request({ Range: "bytes=999999-" }))).status, 416);
  process.env.FOREST_MAP_ARCHIVE = join(directory, "missing.pmtiles");
  assert.equal((await mapInfo()).available, false);
  assert.equal((await serveArchive(request())).status, 404);
  writeFileSync(join(directory, "broken.pmtiles"), "invalid archive");
  process.env.FOREST_MAP_ARCHIVE = join(directory, "broken.pmtiles");
  assert.equal((await mapInfo()).available, false);
});

test("extractor enforces regional budgets and rejects a source that ignores ranges", async () => {
  const options = { source: "https://example.invalid/world.pmtiles", destination: join(directory, "extracted.pmtiles"), bounds: [-180, -85, 180, 85], minZoom: 1, maxZoom: 1 };
  const rangeFetch = async (_url, init) => {
    const range = parseRange(init.headers.Range, synthetic.length);
    return new Response(synthetic.subarray(range.start, range.end + 1), { status: 206 });
  };
  const result = await extractRegion({ ...options, fetchImpl: rangeFetch });
  assert.equal(result.tiles, 3);
  const extracted = new PMTiles(source(readFileSync(options.destination)));
  assert.equal(Buffer.from((await extracted.getZxy(1, 0, 1)).data).toString(), "tile two");
  await assert.rejects(extractRegion({ ...options, source: "http://example.invalid/tiles" }), /HTTPS/);
  await assert.rejects(extractRegion({ ...options, maxZoom: 16 }), /zoom/);
  await assert.rejects(extractRegion({ ...options, fetchImpl: async () => new Response(synthetic) }), /byte ranges/);
  const world = Buffer.from(synthetic); world[100] = 0; world[101] = 15;
  let requests = 0;
  await assert.rejects(extractRegion({ ...options, minZoom: 0, maxZoom: 15, fetchImpl: async (_url, init) => {
    requests++; const range = parseRange(init.headers.Range, world.length);
    return new Response(world.subarray(range.start, range.end + 1), { status: 206 });
  } }), /4096-tile regional limit/);
  assert.equal(requests, 1, "reject oversized areas before downloading any tiles");
});

test("bundled map assets match their pinned hashes and cover the outpost, Butuan and Davao", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../public/maps/asset-manifest.json", import.meta.url)));
  for (const asset of [...manifest.assets, ...(manifest.worker ? [manifest.worker] : []), manifest.archive, manifest.satelliteArchive, manifest.fieldSatelliteArchive]) {
    const bytes = readFileSync(new URL("../public/maps/" + asset.path, import.meta.url));
    assert.equal(bytes.length, asset.bytes, asset.path);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), asset.sha256, asset.path);
  }
  const archive = new PMTiles(source(readFileSync(new URL("../public/maps/" + manifest.archive.path, import.meta.url))));
  const metadata = await archive.getMetadata();
  assert.equal(metadata.version, "4.15.2");
  const header = await archive.getHeader();
  assert.deepEqual([header.minLon, header.minLat, header.maxLon, header.maxLat], manifest.archive.bounds);
  assert.equal(header.numAddressedTiles, manifest.archive.tiles);
  assert.equal(header.minZoom, 6);
  assert.equal(header.maxZoom, 15);

  const satellite = new PMTiles(source(readFileSync(new URL("../public/maps/" + manifest.satelliteArchive.path, import.meta.url))));
  const imagery = await satellite.getHeader();
  assert.equal(imagery.tileType, TileType.Jpeg);
  assert.deepEqual([imagery.minLon, imagery.minLat, imagery.maxLon, imagery.maxLat], manifest.archive.bounds);
  assert.equal(imagery.numAddressedTiles, manifest.satelliteArchive.tiles);
  assert.equal(imagery.minZoom, 6);
  assert.equal(imagery.maxZoom, 13);
  assert.equal((await satellite.getMetadata()).capture_period, manifest.satelliteArchive.capturePeriod);

  const locations = [
    ["Iligan", 124.245, 8.228],
    ["Cagayan de Oro", 124.645, 8.477],
    ["Mapawa–Malasag", 124.7012, 8.4598],
    ["Butuan", 125.5432, 8.948],
    ["Davao City", 125.613, 7.073],
  ];
  function tileAt(archive, zoom, longitude, latitude) {
    const tilesPerAxis = 2 ** zoom;
    const x = Math.floor((longitude + 180) / 360 * tilesPerAxis);
    const y = Math.floor((1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2 * tilesPerAxis);
    return archive.getZxy(zoom, x, y);
  }
  for (const [name, longitude, latitude] of locations) {
    const tile = await tileAt(archive, 15, longitude, latitude);
    assert.ok(tile?.data.byteLength > 0, `${name} has a zoom 15 tile`);
    const { layers } = new VectorTile(new PbfReader(new Uint8Array(tile.data)));
    assert.ok(layers.roads?.length > 0, `${name} has streets`);
    assert.ok(layers.earth?.length > 0, `${name} has land`);
    const image = await tileAt(satellite, 13, longitude, latitude);
    assert.deepEqual([...new Uint8Array(image?.data ?? []).slice(0, 3)], [255, 216, 255], `${name} has satellite imagery`);
  }

  const field = new PMTiles(source(readFileSync(new URL("../public/maps/" + manifest.fieldSatelliteArchive.path, import.meta.url))));
  const fieldHeader = await field.getHeader();
  assert.equal(fieldHeader.tileType, TileType.Jpeg);
  assert.equal(fieldHeader.maxZoom, 14);
  assert.deepEqual([fieldHeader.minLon, fieldHeader.minLat, fieldHeader.maxLon, fieldHeader.maxLat], manifest.fieldSatelliteArchive.bounds);
  const center = await tileAt(field, 14, 124.815, 8.377);
  assert.deepEqual([...new Uint8Array(center?.data ?? []).slice(0, 3)], [255, 216, 255]);
});

test("both map themes validate and request only local renderer resources", () => {
  globalThis.window = { location: { origin: "http://outpost.local" } };
  try {
    for (const dark of [false, true]) {
      const style = offlineStyle("http://outpost.local/api/maps/archive", dark);
      assert.deepEqual(validateStyleMin(style), []);
      assert.ok(style.glyphs.startsWith("http://outpost.local/"));
      assert.ok(style.sprite.startsWith("http://outpost.local/"));
      assert.equal(Object.keys(style.sources).length, 1);
      assert.equal(style.sources.basemap.url, "pmtiles://http://outpost.local/api/maps/archive");
      const fontNames = (expression) => !Array.isArray(expression) ? [] : typeof expression[0] === "string" && expression[0].startsWith("Noto ") ? expression : expression.flatMap(fontNames);
      const fonts = new Set(style.layers.flatMap((layer) => fontNames(layer.layout?.["text-font"])));
      assert.equal(fonts.size, 3);
      for (const font of fonts) assert.ok(["Noto Sans Regular", "Noto Sans Medium", "Noto Sans Italic"].includes(font), font);
    }
  } finally { delete globalThis.window; }
});

test("satellite styles use local raster imagery with place labels above it in both themes", () => {
  globalThis.window = { location: { origin: "http://outpost.local" } };
  try {
    for (const dark of [false, true]) {
      const style = offlineStyle("http://outpost.local/api/maps/archive", dark, "http://outpost.local/api/maps/satellite");
      assert.deepEqual(validateStyleMin(style), []);
      assert.equal(style.sources.satellite.type, "raster");
      assert.equal(style.sources.satellite.url, "pmtiles://http://outpost.local/api/maps/satellite");
      assert.equal(style.layers[1].source, "satellite");
      assert.ok(style.layers.slice(2).some((layer) => layer.type === "symbol" && layer["source-layer"] === "places"));
      assert.ok(style.layers.slice(2).every((layer) => layer.type === "symbol"));
    }
  } finally { delete globalThis.window; }
});

test("the test area shows native imagery before switching to vector street detail", () => {
  globalThis.window = { location: { origin: "http://outpost.local" } };
  try {
    for (const dark of [false, true]) {
      const fieldUrl = "http://outpost.local/api/maps/satellite/field";
      const style = offlineStyle("http://outpost.local/api/maps/archive", dark, "http://outpost.local/api/maps/satellite", { url: fieldUrl, maxZoom: 14 });
      assert.deepEqual(validateStyleMin(style), []);
      assert.equal(style.sources.field.url, `pmtiles://${fieldUrl}`);
      const field = style.layers.find((layer) => layer.id === "field-imagery");
      assert.equal(field.maxzoom, 15);
      const streets = style.layers.filter((layer) => layer.id.startsWith("street-") && layer["source-layer"] === "roads");
      assert.ok(streets.length);
      assert.ok(streets.every((layer) => layer.minzoom >= field.maxzoom));
    }
  } finally { delete globalThis.window; }
});
