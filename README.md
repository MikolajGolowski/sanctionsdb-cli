# sanctionsdb-cli

Zero-dependency Node.js (18+) CLI for offline sanctions watchlist screening against SanctionsDB commercial data packs (US OFAC SDN & Consolidated, EU FSF, UK FCDO OGL v3.0, UN SC).

- **No native bindings:** pure ESM JavaScript — runs identically on Linux, macOS, and Windows without `node-gyp`.
- **Zero outbound calls during screening:** `screen` and `batch` run 100% locally inside your VPC, CI pipeline, or laptop.
- **Deterministic matching:** Unicode NFKD diacritic folding, Latin/Cyrillic transliteration normalization, exact identifier lookup (passports, IMO vessel numbers, tax IDs, crypto wallet addresses), and Jaro-Winkler + token-sort fuzzy name scoring.
- **Auditable output:** every `batch` JSON report pins the exact SHA-256 digest of both the input CSV and the SanctionsDB dataset file.

## Commands

### 1. Screen a single name or identifier
```bash
node ./bin/sanctionsdb.mjs screen "Aero-Caribbean" --data ./sanctions.jsonl --threshold 0.85
node ./bin/sanctionsdb.mjs screen "TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81" --data ./sanctions.jsonl --json
```

### 2. Batch-screen a local CSV file
```bash
node ./bin/sanctionsdb.mjs batch customers.csv \
  --column name \
  --id-column passport \
  --data ./sanctions.jsonl \
  --threshold 0.85 \
  --out audit.json
```

### 3. Pull the latest build (12-Month Refresh Pass)
```bash
node ./bin/sanctionsdb.mjs pull \
  --key sdb_live_your_key \
  --out ./sanctionsdb-pack.zip
```
`pull` checks `https://sanctionsdb.packpasseu.com/api/v1/manifest`, skips downloading if your local ZIP already matches the latest SHA-256, and verifies `X-SanctionsDB-SHA256` before writing the file.

## Scope & Legal Notice

SanctionsDB and `sanctionsdb-cli` are deterministic technical reference tools compiled from official public-government feeds (zero generative AI). They do not provide legal advice, regulatory sign-off, or AML/KYC certification, and do not include PEPs or adverse media.

## Operator & Support

- **Operator:** techrelis Sp. z o.o., ul. Wincentego Pola 10/7, 38-200 Jaslo, Poland (KRS: 0001170930, NIP: 6852359083, REGON: 541619338)
- **Website:** https://sanctionsdb.packpasseu.com
- **Support:** mikolaj@techrelis.com
- **License:** MIT
