import { layers, namedFlavor } from "@protomaps/basemaps";
import type { StyleSpecification } from "maplibre-gl";

const satelliteAttribution = '<a href="https://cloudless.eox.at" target="_blank" rel="noopener noreferrer">EOxCloudless</a> by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2016 &amp; 2017), <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>';

export function offlineStyle(archiveUrl: string, dark: boolean, satelliteUrl?: string, field?: { url: string; maxZoom: number }): StyleSpecification {
  const flavor = dark ? "dark" : "light";
  const baseLayers = layers("basemap", namedFlavor(flavor), { lang: "en" }) as StyleSpecification["layers"];
  const style: StyleSpecification = {
    version: 8,
    glyphs: `${window.location.origin}/maps/glyphs/{fontstack}/{range}.pbf`,
    sprite: `${window.location.origin}/maps/sprites/${flavor}`,
    sources: { basemap: { type: "vector", url: `pmtiles://${archiveUrl}`, attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> · <a href="https://protomaps.com" target="_blank" rel="noopener noreferrer">Protomaps</a>' } },
    layers: baseLayers,
  };
  if (satelliteUrl) {
    style.sources.satellite = { type: "raster", url: `pmtiles://${satelliteUrl}`, tileSize: 256, attribution: satelliteAttribution };
    const streetZoom = field ? field.maxZoom + 1 : 24;
    const placeLabels = baseLayers.flatMap((layer) => {
      if (layer.type !== "symbol" || layer["source-layer"] !== "places") return [];
      if ((layer.minzoom ?? 0) >= streetZoom) return [];
      return [{ ...layer, maxzoom: Math.min(layer.maxzoom ?? 24, streetZoom), paint: {
        ...layer.paint,
        "text-color": "#f4f8f6",
        "text-halo-color": "#14241e",
        "text-halo-width": 1.5,
      } }];
    });
    style.layers = [
      { id: "satellite-background", type: "background", paint: { "background-color": "#15262b" } },
      { id: "satellite-imagery", type: "raster", source: "satellite", maxzoom: streetZoom, paint: { "raster-fade-duration": 0 } },
    ];
    if (field) {
      style.sources.field = { type: "raster", url: `pmtiles://${field.url}`, tileSize: 256 };
      style.layers.push({ id: "field-imagery", type: "raster", source: "field", maxzoom: streetZoom, paint: { "raster-fade-duration": 0 } });
    }
    style.layers.push(...placeLabels);
    if (field) {
      for (const layer of baseLayers) {
        if ((layer.maxzoom ?? 24) <= streetZoom) continue;
        const range = { id: `street-${layer.id}`, minzoom: Math.max(streetZoom, layer.minzoom ?? 0) };
        if (layer.type === "line" && layer["source-layer"] === "roads") {
          style.layers.push({ ...layer, ...range, paint: { ...layer.paint, "line-color": dark ? "#839d92" : "#64796f" } });
        } else if (layer.type === "symbol" && layer["source-layer"] === "roads") {
          style.layers.push({ ...layer, ...range, paint: { ...layer.paint, "text-color": dark ? "#e1ede7" : "#273c33" } });
        } else if (layer.type === "fill" && layer["source-layer"] === "buildings") {
          style.layers.push({ ...layer, ...range, paint: { ...layer.paint, "fill-color": dark ? "#445650" : "#b8c6ba" } });
        } else {
          style.layers.push({ ...layer, ...range });
        }
      }
    }
  }
  return style;
}
