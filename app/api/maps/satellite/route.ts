import { apiError, apiUser } from "@/lib/server/http";
import { serveArchive } from "@/lib/server/maps.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try { await apiUser(); return await serveArchive(request, false, "satellite"); }
  catch (error) { return apiError(error); }
}

export async function HEAD(request: Request) {
  try { await apiUser(); return await serveArchive(request, true, "satellite"); }
  catch (error) { return apiError(error); }
}
