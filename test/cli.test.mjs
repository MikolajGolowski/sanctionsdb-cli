import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  jaroWinkler,
  loadDatasetJsonl,
  normalizeIdentifier,
  normalizeText,
  parseCsv,
  scoreNamePair,
  screenRecord,
  tokenSortJaroWinkler
} from "../lib/matcher.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN = resolve(__dirname, "../bin/sanctionsdb.mjs");

const FIXTURE_RECORDS = [
  {
    entity_uid: "OFAC_SDN:36",
    source: "OFAC_SDN",
    source_id: "36",
    entity_type: "Entity",
    primary_name: "AEROCARIBBEAN AIRLINES",
    normalized_name: "aerocaribbean airlines",
    listed_on: "2004-06-01",
    source_url: "https://sanctionssearch.ofac.treas.gov/Details.aspx?id=36",
    aliases: [{ alias_name: "AERO-CARIBBEAN", normalized_alias: "aero caribbean" }],
    identifiers: [{ id_type: "Company Number", id_value: "CU-99881", normalized_value: "CU99881" }],
    programs: [{ program_name: "CUBA" }]
  },
  {
    entity_uid: "EU_FSF:EU.101.2",
    source: "EU_FSF",
    source_id: "EU.101.2",
    entity_type: "Individual",
    primary_name: "Müller, Łódź-Jürgen",
    normalized_name: "muller lodz jurgen",
    listed_on: "2022-03-15",
    source_url: "https://data.europa.eu/data/datasets/consolidated-list-of-persons-groups-and-entities-subject-to-eu-financial-sanctions",
    aliases: [{ alias_name: "Мюллер Юрген", normalized_alias: "myuller yurgen" }],
    identifiers: [
      { id_type: "Passport", id_value: "DE-9941022", normalized_value: "DE9941022" },
      {
        id_type: "Digital Currency Address - ETH",
        id_value: "0x7F367cC41522cE07553e823bf3be79A889DEbe1B",
        normalized_value: "0X7F367CC41522CE07553E823BF3BE79A889DEBE1B"
      }
    ],
    programs: [{ program_name: "UKR" }]
  },
  {
    entity_uid: "UK_FCDO:RUS0042",
    source: "UK_FCDO",
    source_id: "RUS0042",
    entity_type: "Vessel",
    primary_name: "NORTHERN STAR TANKER",
    normalized_name: "northern star tanker",
    listed_on: "2024-09-10",
    source_url: "https://www.gov.uk/government/publications/the-uk-sanctions-list",
    aliases: [],
    identifiers: [{ id_type: "IMO", id_value: "IMO 9234567", normalized_value: "IMO9234567" }],
    programs: [{ program_name: "The Russia (Sanctions) (EU Exit) Regulations 2019" }]
  }
];

test("normalizeText folds diacritics, special Latin chars, and Cyrillic deterministically", () => {
  assert.equal(normalizeText("Müller, Łódź-Jürgen!"), "muller lodz jurgen");
  assert.equal(normalizeText("Straße Øresund"), "strasse oresund");
  assert.equal(normalizeText("Иван Петров"), "ivan petrov");
  assert.equal(normalizeIdentifier("DE-994 1022"), "DE9941022");
});

test("jaroWinkler and tokenSortJaroWinkler score reordered names and close typos accurately", () => {
  assert.equal(tokenSortJaroWinkler("muller jurgen", "jurgen muller"), 1);
  assert.ok(jaroWinkler("aerocaribbean", "aerocaribean") > 0.94);
  assert.ok(scoreNamePair("Jürgen Müller", "Muller, Jurgen") > 0.99);
  assert.ok(scoreNamePair("Acme Bakery LLC", "AEROCARIBBEAN AIRLINES") < 0.65);
});

test("parseCsv handles quoted commas, escaped quotes, and BOM", () => {
  const csv = '\uFEFFname,passport\r\n"Doe, ""Johnny""",AB-123\r\nJane Smith,CD-456\n';
  const rows = parseCsv(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[1], ['Doe, "Johnny"', "AB-123"]);
});

test("screenRecord matches exact ID, exact crypto wallet, exact alias, and fuzzy typos", async () => {
  const dir = mkdtempSync(join(__dirname, ".tmp-cli-test-"));
  try {
    const jsonlPath = join(dir, "sample.jsonl");
    writeFileSync(jsonlPath, FIXTURE_RECORDS.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const dataset = await loadDatasetJsonl(jsonlPath);

    const walletHits = screenRecord(dataset, {
      query: "0x7F367cC41522cE07553e823bf3be79A889DEbe1B",
      threshold: 0.85
    });
    assert.equal(walletHits.length, 1);
    assert.equal(walletHits[0].match_type, "EXACT_ID");
    assert.equal(walletHits[0].entity_uid, "EU_FSF:EU.101.2");

    const aliasHits = screenRecord(dataset, { query: "Aero Caribbean", threshold: 0.85 });
    assert.equal(aliasHits.length, 1);
    assert.equal(aliasHits[0].match_type, "EXACT_NAME");
    assert.equal(aliasHits[0].entity_uid, "OFAC_SDN:36");

    const fuzzyHits = screenRecord(dataset, { query: "Aerocaribean Airliness", threshold: 0.85 });
    assert.equal(fuzzyHits.length, 1);
    assert.equal(fuzzyHits[0].match_type, "FUZZY");
    assert.ok(fuzzyHits[0].score >= 0.85);

    const noHits = screenRecord(dataset, { query: "Nordic Coffee Roasters GmbH", threshold: 0.85 });
    assert.equal(noHits.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI screen and batch commands produce SHA-256 pinned audit JSON output", () => {
  const dir = mkdtempSync(join(__dirname, ".tmp-cli-e2e-"));
  try {
    const jsonlPath = join(dir, "sanctions.jsonl");
    const manifestPath = join(dir, "MANIFEST.sha256");
    const csvPath = join(dir, "customers.csv");
    const auditPath = join(dir, "audit.json");

    writeFileSync(jsonlPath, FIXTURE_RECORDS.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(manifestPath, "abc123  sanctions.jsonl\n", "utf8");
    writeFileSync(
      csvPath,
      'name,passport\n"Aero-Caribbean",\n"Safe Customer Co",ZZ-000\n"Unknown Person",DE-9941022\n',
      "utf8"
    );

    const screenOut = execFileSync(
      process.execPath,
      [CLI_BIN, "screen", "Aero-Caribbean", "--data", jsonlPath, "--json"],
      { encoding: "utf8" }
    );
    const screenParsed = JSON.parse(screenOut);
    assert.equal(screenParsed.match_count, 1);
    assert.equal(screenParsed.matches[0].source, "OFAC_SDN");
    assert.match(screenParsed.dataset_sha256, /^[a-f0-9]{64}$/);
    assert.match(screenParsed.manifest_sha256, /^[a-f0-9]{64}$/);

    execFileSync(
      process.execPath,
      [
        CLI_BIN,
        "batch",
        csvPath,
        "--column",
        "name",
        "--id-column",
        "passport",
        "--data",
        jsonlPath,
        "--threshold",
        "0.85",
        "--out",
        auditPath
      ],
      { encoding: "utf8" }
    );

    const audit = JSON.parse(readFileSync(auditPath, "utf8"));
    assert.equal(audit.total_rows, 3);
    assert.equal(audit.matched_rows, 2);
    assert.equal(audit.clear_rows, 1);
    assert.equal(audit.results[0].status, "MATCH");
    assert.equal(audit.results[1].status, "NO_MATCH");
    assert.equal(audit.results[2].status, "MATCH");
    assert.equal(audit.results[2].matches[0].match_type, "EXACT_ID");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
