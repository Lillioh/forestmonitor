import { initializeMonitoring, readState } from "./monitoring.mjs";
import { isCloud } from "./deployment.mjs";

export async function monitoringState() {
  if (isCloud()) return (await import("./cloud/mirror.mjs")).cloudState({ allowUnconfigured: true });
  initializeMonitoring({ outpostName: "Forest Outpost 03", location: "Cagayan de Oro Watershed" });
  return readState();
}
