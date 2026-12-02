// Sends the same searches to search_service (Elasticsearch) and search_sql_service (Postgres), one
// kind of search at a time, and reports the latency of each. It first checks that both find the
// same products, as being faster doesn't mean much otherwise. Needs search-seed.js to have run.
//
// Run from backend/DDStore with the search-bench profile up, and the stack started with up -d (see
// stress-ramp.js for why). k6 runs in Docker, on the compose network:
//   bash:       docker run --rm -i --network ddstore_default grafana/k6:2.2.0 run --quiet - < loadtest/search-compare.js
//   PowerShell: Get-Content loadtest/search-compare.js -Raw | docker run --rm -i --network ddstore_default grafana/k6:2.2.0 run --quiet -
// Options, as -e NAME=value:
//   RATE          requests per second of each run (default 50), to compare latency at the same load
//   VUS           when set, send as fast as this many clients can instead, to compare the most each
//                 can serve; served/s is then the result to look at
//   SECONDS       length of each run (default 20)
//   WARM_SECONDS  warm-up before measuring, which the JVM in particular needs (default 30)
//   COUNT         how many products were seeded (default 10000), ES_URL, SQL_URL

import http from "k6/http";
import { fail } from "k6";

const RATE = parseInt(__ENV.RATE || "50", 10);
const VUS = parseInt(__ENV.VUS || "0", 10);
const SECONDS = parseInt(__ENV.SECONDS || "20", 10);
const WARM_SECONDS = parseInt(__ENV.WARM_SECONDS || "30", 10);
const COUNT = parseInt(__ENV.COUNT || "10000", 10);

const BACKENDS = {
  es: { label: "Elasticsearch", url: __ENV.ES_URL || "http://search_es_bench:8889" },
  sql: { label: "Postgres", url: __ENV.SQL_URL || "http://search_sql_service:8890" },
};

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

const SEARCH = "/search/products/search";
const AUTOCOMPLETE = "/search/products/autocomplete";
const search = (searchTerm, extra = {}) => ({
  path: SEARCH,
  state: { current: 1, resultsPerPage: 20, searchTerm, ...extra },
});

// Each kind of search stresses something different. terms holds what the parity check runs.
const KINDS = {
  // Matches most products, so all of them have to be ranked.
  "common word": { terms: ["pc", "gaming", "rtx", "ryzen", "core", "văn phòng", "đồ họa"], request: search },
  // Any word may match, so these match even more, with more words to score.
  "several words": {
    terms: ["pc gaming asus rtx 4060", "ryzen 7 7800x3d rtx 4090", "core i5 văn phòng dell", "tản nhiệt nước aio 240mm"],
    request: search,
  },
  // Matches one product.
  "product code": {
    terms: ["dd00042", "dd01234", "dd09999"],
    request: () => search(`dd${String(Math.floor(Math.random() * COUNT)).padStart(5, "0")}`),
  },
  // Each typo has to be turned into the words it could mean.
  typo: { terms: ["gamng", "gmaing", "ryzn", "asuss", "gigabite", "predatr", "legoin", "văn phong"], request: search },
  "filter and sort": {
    terms: ["gaming"],
    request: (term) =>
      search(term, {
        filter: [{ name: "brand.keyword", filterValue: [pick(["ASUS", "MSI", "Dell", "Acer"])] }],
        sort: { sort: "price", sortDirection: 1 },
      }),
  },
  // Offset paging has to go through all the earlier results.
  "deep page": { terms: ["gaming", "rtx"], request: (term) => search(term, { current: 100 }) },
  autocomplete: {
    terms: ["g", "ga", "gam", "gami", "as", "asu", "ry", "ryz", "rt", "rtx", "pc ga", "gaming ro", "văn ph"],
    request: (searchTerm) => ({ path: AUTOCOMPLETE, state: { current: 1, resultsPerPage: 10, searchTerm } }),
  },
};
const KIND_NAMES = Object.keys(KINDS);

const scenarios = {
  warmup: { executor: "constant-vus", vus: 20, duration: `${WARM_SECONDS}s`, exec: "warmup", gracefulStop: "2s" },
};
const thresholds = {};
let start = WARM_SECONDS + 3;
KIND_NAMES.forEach((kind, index) => {
  // Taking turns going first, so neither side always runs right after the warm-up.
  for (const backend of index % 2 === 0 ? ["es", "sql"] : ["sql", "es"]) {
    const load =
      VUS > 0
        ? { executor: "constant-vus", vus: VUS, duration: `${SECONDS}s` }
        : { executor: "constant-arrival-rate", rate: RATE, timeUnit: "1s", duration: `${SECONDS}s`, preAllocatedVUs: 50, maxVUs: 500 };
    scenarios[`${index}_${backend}`] = {
      ...load,
      startTime: `${start}s`,
      gracefulStop: "5s",
      exec: "measure",
      env: { BACKEND: backend, KIND: kind },
      tags: { backend, kind },
    };
    // k6 only reports a tagged metric if a threshold names it; these thresholds can't fail.
    thresholds[`http_req_duration{backend:${backend},kind:${kind}}`] = ["max>=0"];
    thresholds[`http_req_failed{backend:${backend},kind:${kind}}`] = ["rate>=0"];
    start += SECONDS + 3;
  }
});

export const options = {
  scenarios,
  thresholds,
  setupTimeout: "2m",
  summaryTrendStats: ["med", "p(95)", "p(99)", "max"],
};

const params = (tags = {}) => ({ headers: { "Content-Type": "application/json" }, timeout: "10s", tags });

function send(backend, { path, state }, tags) {
  return http.post(`${BACKENDS[backend].url}${path}`, JSON.stringify({ state }), params(tags));
}

// Runs every search once on both sides, and compares what they found.
export function setup() {
  const rows = [];
  for (const kind of KIND_NAMES) {
    for (const term of KINDS[kind].terms) {
      const request = KINDS[kind].request(term);
      const body = { ...request, state: { ...request.state, searchTerm: term } };
      const [es, sql] = ["es", "sql"].map((backend) => {
        const res = send(backend, body);
        if (res.status !== 200) {
          fail(`${BACKENDS[backend].label}: "${term}" returned ${res.status}: ${String(res.body).slice(0, 300)}; has search-seed.js run?`);
        }
        return { total: res.json("pagination.total"), ids: (res.json("data") || []).map((p) => p.id) };
      });
      const shared = es.ids.filter((id) => sql.ids.includes(id)).length;
      rows.push({ kind, term, es: es.total, sql: sql.total, shared, shown: Math.max(es.ids.length, sql.ids.length) });
    }
  }
  return { rows };
}

export function warmup() {
  const kind = pick(KIND_NAMES);
  const definition = KINDS[kind];
  send(pick(["es", "sql"]), definition.request(pick(definition.terms)), { phase: "warmup" });
}

export function measure() {
  const definition = KINDS[__ENV.KIND];
  const res = send(__ENV.BACKEND, definition.request(pick(definition.terms)));
  if (res.status !== 200 && Math.random() < 0.01) {
    console.warn(`${__ENV.BACKEND} ${__ENV.KIND} failed: ${res.status} ${res.error} ${String(res.body).slice(0, 200)}`);
  }
}

function pad(value, width) {
  return String(value).padStart(width);
}

function report(data) {
  const lines = ["", `Same searches on both, ${VUS > 0 ? `${VUS} clients as fast as they can go` : `${RATE} req/s`}, ${SECONDS} s per run. Times in ms.`, ""];
  lines.push(`${"".padEnd(16)} ${"".padEnd(14)} ${pad("served/s", 8)} ${pad("errors", 7)} ${pad("p50", 8)} ${pad("p95", 8)} ${pad("p99", 8)} ${pad("max", 8)}`);
  for (const kind of KIND_NAMES) {
    const p50 = {};
    ["es", "sql"].forEach((backend, index) => {
      const duration = data.metrics[`http_req_duration{backend:${backend},kind:${kind}}`].values;
      const failed = data.metrics[`http_req_failed{backend:${backend},kind:${kind}}`].values;
      const served = (failed.passes + failed.fails) / SECONDS;
      p50[backend] = duration.med;
      lines.push(
        `${(index === 0 ? kind : "").padEnd(16)} ${BACKENDS[backend].label.padEnd(14)} ${pad(served.toFixed(1), 8)} ${pad(`${(failed.rate * 100).toFixed(2)}%`, 7)} ` +
          `${pad(duration.med.toFixed(1), 8)} ${pad(duration["p(95)"].toFixed(1), 8)} ${pad(duration["p(99)"].toFixed(1), 8)} ${pad(duration.max.toFixed(0), 8)}`
      );
    });
    const [faster, ratio] = p50.es <= p50.sql ? ["Elasticsearch", p50.sql / p50.es] : ["Postgres", p50.es / p50.sql];
    lines.push(`${"".padEnd(16)} ${faster} is ${ratio.toFixed(1)}x faster at p50`);
  }

  lines.push("", "Do they find the same products? (matches on each, and how many of the first page are the same)", "");
  lines.push(`${"".padEnd(16)} ${"search".padEnd(28)} ${pad("ES", 7)} ${pad("Postgres", 8)} ${pad("same", 7)}`);
  for (const row of data.setup_data.rows) {
    const flag = row.es === row.sql ? "" : "  <- different matches";
    lines.push(`${row.kind.padEnd(16)} ${row.term.padEnd(28)} ${pad(row.es, 7)} ${pad(row.sql, 8)} ${pad(`${row.shared}/${row.shown}`, 7)}${flag}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function handleSummary(data) {
  return { stdout: report(data) };
}
