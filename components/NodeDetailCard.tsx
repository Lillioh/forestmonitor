"use client";

import { formatRelativeTime } from "@/lib/format";
import type { SensorNode } from "@/lib/types";

export default function NodeDetailCard({
  node,
  now,
}: {
  node: SensorNode;
  now: number;
}) {
  const statusColor = node.status === "ONLINE" ? "var(--status-online)" : "var(--text-muted)";
  return (
    <div
      className="
        rounded-lg
        border border-[var(--border)]
        bg-[var(--card)]
        p-4
      "
    >
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-semibold text-[var(--text)]">
            {node.name}
          </p>

          <p className="text-[10px] text-[var(--text-muted)]">
            {node.lat.toFixed(4)}° N, {node.lng.toFixed(4)}° E
          </p>
          <p className="text-[10px] text-[var(--text-muted)]">
            {node.lastGpsAt ? "Last reported GPS position" : "Configured node position"}
          </p>
        </div>

        <span
          className="
            flex items-center gap-1.5
            rounded
            bg-[var(--panel)]
            px-2 py-1
            text-[9px] font-bold
          "
          style={{
            color: statusColor,
          }}
        >
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{
              backgroundColor: statusColor,
            }}
          />

          {node.status}

          <span
            className="
              ml-1 font-normal
              text-[var(--text-muted)]
            "
          >
            {node.uptimeHours === null ? "Uptime not reported" : `${node.uptimeHours.toLocaleString()} hrs UPTIME`}
          </span>
        </span>
      </div>

      <p
        className="
          mt-1 text-[10px]
          text-[var(--text-muted)]
        "
      >
        Deployed: {node.deployed}
      </p>

      <dl className="mt-4 grid grid-cols-[6rem_1fr] gap-x-2 gap-y-2.5 text-[10px]">
        <dt className="text-[var(--text-muted)]">Last contact</dt>
        <dd className="text-[var(--text)]">
          {node.lastSyncAt ? formatRelativeTime(node.lastSyncAt, now) : "No telemetry received"}
        </dd>
        <dt className="text-[var(--text-muted)]">Last GPS fix</dt>
        <dd className="text-[var(--text)]">
          {node.lastGpsAt ? formatRelativeTime(node.lastGpsAt, now) : "Waiting for GPS fix"}
        </dd>
        <dt className="text-[var(--text-muted)]">Latest audio</dt>
        <dd className="text-[var(--text)]">
          {node.lastClassification ? (
            <>
              {node.lastClassification.detected ? "Chainsaw detected" : "NOT CHAINSAW"} · {(node.lastClassification.probability * 100).toFixed(1)}% chainsaw score
              <span className="block text-[var(--text-muted)]">
                {formatRelativeTime(node.lastClassification.receivedAt, now)}
              </span>
            </>
          ) : "No clip classified yet"}
        </dd>
      </dl>
    </div>
  );
}
