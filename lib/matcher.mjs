import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const SPECIAL_LATIN_MAP = {
  "ß": "ss",
  "æ": "ae",
  "œ": "oe",
  "ø": "o",
  "đ": "d",
  "ð": "d",
  "þ": "th",
  "ł": "l",
  "ı": "i"
};

const CYRILLIC_MAP = {
  "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e",
  "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
  "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
  "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
  "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
  "і": "i", "ї": "yi", "є": "ye", "ґ": "g"
};

/**
 * Deterministic Unicode NFKD diacritic folding, Latin ligature/special folding,
 * basic Cyrillic-to-Latin transliteration, and punctuation/whitespace normalization.
 */
export function normalizeText(input) {
  if (typeof input !== "string") return "";
  let s = input.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  let out = "";
  for (const ch of s) {
    if (SPECIAL_LATIN_MAP[ch] !== undefined) {
      out += SPECIAL_LATIN_MAP[ch];
    } else if (CYRILLIC_MAP[ch] !== undefined) {
      out += CYRILLIC_MAP[ch];
    } else {
      out += ch;
    }
  }
  return out
    .replace(/[^a-z0-9\u0600-\u06ff\u4e00-\u9fff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalize an identifier (passport, IMO, tax ID, crypto wallet) to compact uppercase ASCII.
 */
export function normalizeIdentifier(input) {
  if (typeof input !== "string") return "";
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase();
}

/**
 * Compute standard Jaro similarity in [0, 1].
 */
export function jaroSimilarity(a, b) {
  if (a === b) return a.length === 0 ? 0 : 1;
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0 || lenB === 0) return 0;

  const matchDistance = Math.max(0, Math.floor(Math.max(lenA, lenB) / 2) - 1);
  const aMatches = new Uint8Array(lenA);
  const bMatches = new Uint8Array(lenB);

  let matches = 0;
  for (let i = 0; i < lenA; i++) {
    const start = Math.max(0, i - matchDistance);
    const end = Math.min(i + matchDistance + 1, lenB);
    for (let j = start; j < end; j++) {
      if (bMatches[j] || a[i] !== b[j]) continue;
      aMatches[i] = 1;
      bMatches[j] = 1;
      matches++;
      break;
    }
  }

  if (matches === 0) return 0;

  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < lenA; i++) {
    if (!aMatches[i]) continue;
    while (!bMatches[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }

  return (
    matches / lenA +
    matches / lenB +
    (matches - transpositions / 2) / matches
  ) / 3;
}

/**
 * Compute Jaro-Winkler similarity in [0, 1] (prefix scale 0.1, max prefix 4).
 */
export function jaroWinkler(a, b, prefixScale = 0.1) {
  const jaro = jaroSimilarity(a, b);
  if (jaro === 0 || jaro === 1) return jaro;
  let prefix = 0;
  const maxPrefix = Math.min(4, a.length, b.length);
  for (let i = 0; i < maxPrefix; i++) {
    if (a[i] === b[i]) prefix++;
    else break;
  }
  return jaro + prefix * prefixScale * (1 - jaro);
}

/**
 * Token-sort Jaro-Winkler score: sorts whitespace-separated tokens alphabetically
 * so "Doe, John" and "John Doe" score 1.0.
 */
export function tokenSortJaroWinkler(normA, normB) {
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const sortedA = normA.split(" ").filter(Boolean).sort().join(" ");
  const sortedB = normB.split(" ").filter(Boolean).sort().join(" ");
  return jaroWinkler(sortedA, sortedB);
}

/**
 * Combined deterministic name similarity score in [0, 1].
 */
export function scoreNamePair(rawA, rawB) {
  const a = normalizeText(rawA);
  const b = normalizeText(rawB);
  if (!a || !b) return 0;
  if (a === b) return 1;
  return Math.max(jaroWinkler(a, b), tokenSortJaroWinkler(a, b));
}

/**
 * Load a SanctionsDB JSONL file into memory with pre-normalized lookup structures.
 */
export async function loadDatasetJsonl(filePath) {
  const records = [];
  const idIndex = new Map();
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const rec = JSON.parse(trimmed);
    const normPrimary = rec.normalized_name || normalizeText(rec.primary_name || "");
    const names = [
      { raw: rec.primary_name || "", norm: normPrimary, kind: "primary" }
    ];
    const seenNorm = new Set([normPrimary]);
    for (const al of rec.aliases || []) {
      const raw = typeof al === "string" ? al : al.alias_name || "";
      const norm = (typeof al === "object" && al.normalized_alias) || normalizeText(raw);
      if (norm && !seenNorm.has(norm)) {
        seenNorm.add(norm);
        names.push({ raw, norm, kind: "alias" });
      }
    }

    const identifiers = [];
    for (const idObj of rec.identifiers || []) {
      const normVal = idObj.normalized_value || normalizeIdentifier(idObj.id_value || "");
      if (!normVal) continue;
      identifiers.push({
        id_type: idObj.id_type || "ID",
        id_value: idObj.id_value || normVal,
        normalized_value: normVal
      });
      let bucket = idIndex.get(normVal);
      if (!bucket) {
        bucket = [];
        idIndex.set(normVal, bucket);
      }
      bucket.push(records.length);
    }

    // Also index official source_id for exact lookup
    const normSourceId = normalizeIdentifier(String(rec.source_id || ""));
    if (normSourceId) {
      let bucket = idIndex.get(normSourceId);
      if (!bucket) {
        bucket = [];
        idIndex.set(normSourceId, bucket);
      }
      bucket.push(records.length);
    }

    records.push({
      entity_uid: rec.entity_uid,
      source: rec.source,
      source_id: rec.source_id,
      entity_type: rec.entity_type,
      primary_name: rec.primary_name,
      listed_on: rec.listed_on || null,
      source_url: rec.source_url || null,
      programs: (rec.programs || []).map((p) => (typeof p === "string" ? p : p.program_name)),
      names,
      identifiers
    });
  }

  return { records, idIndex };
}

/**
 * Screen a single query (name and/or identifier) against a loaded SanctionsDB dataset.
 */
export function screenRecord(dataset, { query = "", idQuery = "", threshold = 0.85, limit = 10 } = {}) {
  const { records, idIndex } = dataset;
  const normQuery = normalizeText(query);
  const normIdDirect = normalizeIdentifier(idQuery || query);
  const matchesByUid = new Map();

  // 1. Exact identifier match (passport, IMO, crypto wallet, source_id)
  if (normIdDirect.length >= 4 && idIndex.has(normIdDirect)) {
    for (const idx of idIndex.get(normIdDirect)) {
      const rec = records[idx];
      const matchedId =
        rec.identifiers.find((x) => x.normalized_value === normIdDirect) ||
        { id_type: "SOURCE_ID", id_value: String(rec.source_id) };
      matchesByUid.set(rec.entity_uid, {
        entity_uid: rec.entity_uid,
        source: rec.source,
        source_id: rec.source_id,
        entity_type: rec.entity_type,
        primary_name: rec.primary_name,
        match_type: "EXACT_ID",
        score: 1.0,
        matched_field: `${matchedId.id_type}: ${matchedId.id_value}`,
        programs: rec.programs,
        listed_on: rec.listed_on,
        source_url: rec.source_url
      });
    }
  }

  // 2. Exact & fuzzy name / alias match
  if (normQuery.length >= 2) {
    const queryTokens = normQuery.split(" ").filter(Boolean);
    const sortedQuery = [...queryTokens].sort().join(" ");

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      const existing = matchesByUid.get(rec.entity_uid);
      if (existing && existing.match_type === "EXACT_ID") continue;

      let bestScore = 0;
      let bestRaw = "";
      let exact = false;

      for (const candidate of rec.names) {
        if (!candidate.norm) continue;
        if (candidate.norm === normQuery) {
          bestScore = 1.0;
          bestRaw = candidate.raw;
          exact = true;
          break;
        }
        // Fast length-ratio prefilter: impossible to reach threshold if lengths differ wildly
        const maxLen = Math.max(normQuery.length, candidate.norm.length);
        const minLen = Math.min(normQuery.length, candidate.norm.length);
        if (minLen / maxLen < Math.max(0.35, threshold - 0.35)) continue;

        const jw = jaroWinkler(normQuery, candidate.norm);
        let score = jw;
        if (score < threshold || queryTokens.length > 1) {
          const sortedCand = candidate.norm.split(" ").filter(Boolean).sort().join(" ");
          const ts = jaroWinkler(sortedQuery, sortedCand);
          if (ts > score) score = ts;
        }
        if (score > bestScore) {
          bestScore = score;
          bestRaw = candidate.raw;
        }
      }

      if (bestScore >= threshold) {
        matchesByUid.set(rec.entity_uid, {
          entity_uid: rec.entity_uid,
          source: rec.source,
          source_id: rec.source_id,
          entity_type: rec.entity_type,
          primary_name: rec.primary_name,
          match_type: exact ? "EXACT_NAME" : "FUZZY",
          score: Number(bestScore.toFixed(4)),
          matched_field: bestRaw,
          programs: rec.programs,
          listed_on: rec.listed_on,
          source_url: rec.source_url
        });
      }
    }
  }

  return Array.from(matchesByUid.values())
    .sort((a, b) => b.score - a.score || a.primary_name.localeCompare(b.primary_name))
    .slice(0, limit);
}

/**
 * Minimal RFC 4180 compliant CSV parser (handles quoted fields, embedded commas/newlines, BOM).
 */
export function parseCsv(text) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (clean[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

/**
 * Compute SHA-256 hex digest of a file synchronously (for dataset pinning).
 */
export function sha256File(filePath) {
  const buf = readFileSync(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Read optional adjacent MANIFEST.sha256 if present next to the JSONL data file.
 */
export function readAdjacentManifestSha(dataFilePath) {
  const manifestPath = join(dirname(dataFilePath), "MANIFEST.sha256");
  if (!existsSync(manifestPath)) return null;
  return sha256File(manifestPath);
}
