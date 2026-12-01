import { backup, DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { getDatabase } from "../lib/server/database.mjs";
import { resetMonitoring } from "../lib/server/monitoring.mjs";

async function saveBackup(db, path) {
  await backup(db, path);
  chmodSync(path, 0o600);
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    if (copy.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw new Error("Backup failed its integrity check.");
  } finally {
    copy.close();
  }
}

const [spoolPath, backupPath] = process.argv.slice(2);
if (!spoolPath || !backupPath || process.argv.length !== 4) {
  throw new Error("Usage: node --env-file-if-exists=.env.local scripts/reset-monitoring.mjs <stopped receiver spool> <new backup directory>");
}

const livePath = resolve(process.env.FOREST_DATABASE_PATH || "data/forest-monitor.sqlite");
if (!statSync(livePath).isFile() || !statSync(spoolPath).isFile() || livePath === resolve(spoolPath)) {
  throw new Error("Expected separate existing dashboard and receiver databases.");
}

process.umask(0o077);
mkdirSync(backupPath, { mode: 0o700 });
const app = getDatabase();
const spool = new DatabaseSync(spoolPath, { readOnly: true });
try {
  const meta = spool.prepare("SELECT key, value FROM meta WHERE key IN ('receiver_id', 'sequence')").all();
  const receiverId = meta.find(({ key }) => key === "receiver_id")?.value;
  const sequence = meta.find(({ key }) => key === "sequence")?.value;
  const throughSequence = Number(sequence);
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(receiverId) ||
      !/^\d+$/.test(sequence) || !Number.isSafeInteger(throughSequence)) {
    throw new Error("The receiver spool has no valid identity or event sequence.");
  }
  if (!app.prepare("SELECT 1 FROM configuration WHERE key = 'settings'").get() ||
      !app.prepare("SELECT 1 FROM users LIMIT 1").get()) {
    throw new Error("The dashboard database has no settings or user account.");
  }
  await saveBackup(app, join(backupPath, "dashboard.sqlite"));
  await saveBackup(spool, join(backupPath, "receiver.sqlite"));
  resetMonitoring({ receiverId, throughSequence });
  const remaining = app.prepare(`
    SELECT (SELECT count(*) FROM incidents) AS incidents, (SELECT count(*) FROM sensors) AS sensors,
           (SELECT count(*) FROM node_events) AS node_events, (SELECT count(*) FROM teams) AS teams,
           (SELECT count(*) FROM audit_log) AS audit_log, (SELECT count(*) FROM users) AS users
  `).get();
  console.log(JSON.stringify({ backupDirectory: resolve(backupPath), remaining }));
} finally {
  spool.close();
  app.close();
}
