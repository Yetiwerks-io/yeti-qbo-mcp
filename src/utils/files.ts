// File utilities for report output

import { writeFileSync } from "fs";
import { join } from "path";
import tmp from "tmp";

// Enable automatic cleanup on process exit
tmp.setGracefulCleanup();

// Lazy temp directory — only created on first writeReport() call
let reportsDir: string | null = null;

function getReportsDir(): string {
  if (!reportsDir) {
    const tmpDir = tmp.dirSync({ prefix: "qb-reports-", unsafeCleanup: true });
    reportsDir = tmpDir.name;
  }
  return reportsDir;
}

// Handle signals for graceful cleanup
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

export function writeReport(reportType: string, data: unknown): string {
  const dir = getReportsDir();
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `${reportType}-${timestamp}.json`;
  const filepath = join(dir, filename);
  writeFileSync(filepath, JSON.stringify(data, null, 2));
  return filepath;
}

/**
 * Write downloaded bytes (an attachment fetched from QuickBooks) into the same
 * session temp directory as the reports, keeping the original name readable.
 *
 * The name comes from QuickBooks, so it is reduced to a plain basename with a
 * conservative character set before it touches the filesystem: no separators,
 * no "..", nothing that could land the file outside the temp directory. The
 * timestamp prefix keeps two downloads of the same name from colliding.
 */
export function writeDownloadedFile(fileName: string, data: Uint8Array): string {
  const dir = getReportsDir();
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const safe = base.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^[.\s]+/, "").slice(0, 120) || "attachment";
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filepath = join(dir, `${timestamp}-${safe}`);
  writeFileSync(filepath, data, { flag: "wx" });
  return filepath;
}
