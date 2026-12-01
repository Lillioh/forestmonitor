type MapBounds = [number, number, number, number];

export interface MapInfo {
  available: boolean;
  reason?: string;
  bytes?: number;
  minZoom?: number;
  maxZoom?: number;
  bounds?: MapBounds;
  dataVersion?: string;
  dataDate?: string;
  archiveUrl?: string;
  satellite?: {
    archiveUrl: string;
    capturePeriod: string;
    maxZoom: number;
    field?: { archiveUrl: string; bounds: MapBounds; maxZoom: number };
  };
}
export function mapInfo(): Promise<MapInfo>;
export function serveArchive(request: Request, head?: boolean, layer?: "vector" | "satellite" | "field"): Promise<Response>;
export function parseRange(value: string | null, size: number): { start: number; end: number } | null;
