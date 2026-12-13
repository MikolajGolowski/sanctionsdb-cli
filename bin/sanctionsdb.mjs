#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  loadDatasetJsonl,
  parseCsv,
  readAdjacentManifestSha,
  screenRecord,
  sha256File
} from "../lib/matcher.mjs";

const VERSION = "1.0.0";
const DEFAULT_BASE_URL = "https://sanctionsdb.packpasseu.com";

function printHelp() {
  console.log(`sanctionsdb v${VERSION} — Offline 4-jurisdiction sanctions screening CLI (MIT)
Operator: techrelis Sp. z o.o. | Support: mikolaj@techrelis.com
Notice: Technical reference utility only — not legal advice or AML/KYC certification.

Usage:
  sanctionsdb screen "<name-or-id>" --data ./sanctions.jsonl [--id "<id>"] [--threshold 0.85] [--limit 10] [--json]
  sanctionsdb batch <input.csv> --column <col> --data ./sanctions.jsonl [--id-column <col>] [--threshold 0.85] [--out audit.json]
  sanctionsdb pull --key <license_key> [--out ./sanctionsdb-pack.zip] [--base-url https://sanctionsdb.packpasseu.com]
  sanctionsdb --version | --help
`);
}

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function parseThreshold(raw) {
  if (raw === undefined) return 0.85;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0.5 || n > 1) {
    throw new Error("Invalid --threshold: expected a number between 0.50 and 1.00.");
  }
  return n;
}

async function cmdScreen(positionals, flags) {
  const query = positionals[0] || "";
  const idQuery = typeof flags.id === "string" ? flags.id : "";
  if (!query.trim() && !idQuery.trim()) {
    throw new Error('Provide a query string: sanctionsdb screen "Example Name" --data ./sanctions.jsonl');
  }
  const dataPath = resolve(String(flags.data || "./sanctions.jsonl"));
  if (!existsSync(dataPath)) {
    throw new Error(`Dataset file not found: ${dataPath}`);
  }
  const threshold = parseThreshold(flags.threshold);
  const limit = Math.max(1, Math.min(100, Number(flags.limit || 10) || 10));

  const dataset = await loadDatasetJsonl(dataPath);
  const matches = screenRecord(dataset, { query, idQuery, threshold, limit });
  const dataSha256 = sha256File(dataPath);
  const manifestSha256 = readAdjacentManifestSha(dataPath);

  const payload = {
    tool: `sanctionsdb/${VERSION}`,
    screened_at: new Date().toISOString(),
    query,
    id_query: idQuery || null,
    threshold,
    dataset_file: dataPath,
    dataset_sha256: dataSha256,
    manifest_sha256: manifestSha256,
    records_scanned: dataset.records.length,
    match_count: matches.length,
    matches
  };

  if (flags.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(`Query: "${query || idQuery}" | Threshold: ${threshold.toFixed(2)} | Records: ${dataset.records.length}`);
  console.log(`Dataset SHA-256: ${dataSha256.slice(0, 16)}...`);
  if (matches.length === 0) {
    console.log("No matches above threshold.");
    return;
  }
  for (const m of matches) {
    const tag = m.match_type === "FUZZY" ? `FUZZY ${m.score.toFixed(2)}` : m.match_type;
    const programs = m.programs.length ? ` [${m.programs.slice(0, 2).join(", ")}]` : "";
    console.log(`- [${tag}] ${m.primary_name} (${m.entity_type}) | ${m.source} ${m.source_id}${programs} | matched: ${m.matched_field}`);
  }
}

async function cmdBatch(positionals, flags) {
  const csvPath = positionals[0];
  if (!csvPath) {
    throw new Error("Provide a CSV file: sanctionsdb batch customers.csv --column name --data ./sanctions.jsonl");
  }
  const resolvedCsv = resolve(csvPath);
  if (!existsSync(resolvedCsv)) {
    throw new Error(`CSV input file not found: ${resolvedCsv}`);
  }
  const dataPath = resolve(String(flags.data || "./sanctions.jsonl"));
  if (!existsSync(dataPath)) {
    throw new Error(`Dataset file not found: ${dataPath}`);
  }
  const nameCol = String(flags.column || "name");
  const idCol = typeof flags["id-column"] === "string" ? flags["id-column"] : null;
  const threshold = parseThreshold(flags.threshold);
  const limit = Math.max(1, Math.min(25, Number(flags.limit || 5) || 5));

  const rows = parseCsv(readFileSync(resolvedCsv, "utf8"));
  if (rows.length < 2) {
    throw new Error("CSV file must include a header row and at least one data row.");
  }

  const header = rows[0].map((h) => h.trim());
  const nameIdx = header.findIndex((h) => h.toLowerCase() === nameCol.toLowerCase());
  if (nameIdx === -1) {
    throw new Error(`Column "${nameCol}" not found in CSV headers: ${header.join(", ")}`);
  }
  const idIdx = idCol ? header.findIndex((h) => h.toLowerCase() === idCol.toLowerCase()) : -1;
  if (idCol && idIdx === -1) {
    throw new Error(`ID column "${idCol}" not found in CSV headers: ${header.join(", ")}`);
  }

  const dataset = await loadDatasetJsonl(dataPath);
  const dataSha256 = sha256File(dataPath);
  const manifestSha256 = readAdjacentManifestSha(dataPath);

  const results = [];
  let matchedRows = 0;
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const query = (r[nameIdx] || "").trim();
    const idQuery = idIdx >= 0 ? (r[idIdx] || "").trim() : "";
    const matches = screenRecord(dataset, { query, idQuery, threshold, limit });
    if (matches.length > 0) matchedRows++;
    results.push({
      row_number: i + 1,
      input_name: query,
      input_id: idQuery || null,
      status: matches.length > 0 ? "MATCH" : "NO_MATCH",
      matches
    });
  }

  const auditReport = {
    schema_version: "1.0",
    tool: `sanctionsdb/${VERSION}`,
    screened_at: new Date().toISOString(),
    disclaimer:
      "Deterministic technical reference screening against public government lists (OFAC, EU FSF, UK FCDO, UN SC). Not legal advice or AML/KYC certification.",
    input_file: resolvedCsv,
    input_sha256: sha256File(resolvedCsv),
    dataset_file: dataPath,
    dataset_sha256: dataSha256,
    manifest_sha256: manifestSha256,
    threshold,
    total_rows: results.length,
    matched_rows: matchedRows,
    clear_rows: results.length - matchedRows,
    results
  };

  const jsonOutput = JSON.stringify(auditReport, null, 2);
  if (typeof flags.out === "string" && flags.out.trim()) {
    const outPath = resolve(flags.out);
    writeFileSync(outPath, jsonOutput + "\n", "utf8");
    console.log(
      `Screened ${results.length} rows (${matchedRows} matched, ${results.length - matchedRows} no-match). Audit log written to ${outPath}`
    );
    console.log(`Dataset SHA-256: ${dataSha256}`);
  } else {
    console.log(jsonOutput);
  }
}

async function cmdPull(flags) {
  const key = typeof flags.key === "string" ? flags.key.trim() : "";
  if (!key) {
    throw new Error("Provide a license key: sanctionsdb pull --key sdb_live_... --out ./sanctionsdb-pack.zip");
  }
  const baseUrl = String(flags["base-url"] || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const outPath = resolve(String(flags.out || "./sanctionsdb-pack.zip"));

  const manifestRes = await fetch(`${baseUrl}/api/v1/manifest`, {
    headers: { "User-Agent": `sanctionsdb-cli/${VERSION}` }
  });
  if (!manifestRes.ok) {
    throw new Error(`Failed to fetch manifest (${manifestRes.status} ${manifestRes.statusText}).`);
  }
  const manifest = await manifestRes.json();

  if (existsSync(outPath) && manifest.sha256) {
    const existingSha = sha256File(outPath);
    if (existingSha.toLowerCase() === String(manifest.sha256).toLowerCase()) {
      console.log(`Already up to date: build ${manifest.version} (SHA-256 ${existingSha.slice(0, 16)}...).`);
      return;
    }
  }

  console.log(`Downloading SanctionsDB build ${manifest.version || "latest"}...`);
  const dlRes = await fetch(`${baseUrl}/api/v1/download`, {
    headers: {
      Authorization: `Bearer ${key}`,
      "User-Agent": `sanctionsdb-cli/${VERSION}`
    }
  });
  if (!dlRes.ok) {
    const msg = await dlRes.text().catch(() => "");
    throw new Error(`Download failed (${dlRes.status}): ${msg.slice(0, 200)}`);
  }

  const bytes = new Uint8Array(await dlRes.arrayBuffer());
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  const expectedSha = (dlRes.headers.get("x-sanctionsdb-sha256") || manifest.sha256 || "").toLowerCase();

  if (expectedSha && actualSha !== expectedSha) {
    throw new Error(`SHA-256 checksum mismatch! Expected ${expectedSha}, got ${actualSha}. File not written.`);
  }

  writeFileSync(outPath, bytes);
  console.log(`Saved ${bytes.byteLength.toLocaleString("en-US")} bytes to ${outPath}`);
  console.log(`Verified SHA-256: ${actualSha}`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }
  if (args.includes("--version") || args.includes("-v")) {
    console.log(VERSION);
    return;
  }

  const [command, ...rest] = args;
  const { positionals, flags } = parseFlags(rest);

  if (command === "screen") {
    await cmdScreen(positionals, flags);
  } else if (command === "batch") {
    await cmdBatch(positionals, flags);
  } else if (command === "pull") {
    await cmdPull(flags);
  } else {
    throw new Error(`Unknown command "${command}". Run "sanctionsdb --help" for usage.`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
