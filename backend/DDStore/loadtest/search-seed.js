// Puts the same fake products in both sides of the search comparison, through their bulk routes,
// and reports how long each took. Run it before search-compare.js.
//
// Run from backend/DDStore, after docker compose --profile search-bench up -d --build search_es_bench search_sql_service:
//   bash:       docker run --rm -i --network ddstore_default grafana/k6:2.2.0 run --quiet - < loadtest/search-seed.js
//   PowerShell: Get-Content loadtest/search-seed.js -Raw | docker run --rm -i --network ddstore_default grafana/k6:2.2.0 run --quiet -
// Options, as -e NAME=value: COUNT (default 10000), BATCH (default 500), ES_URL, SQL_URL.
//
// The products only depend on their number, so running this again replaces them instead of adding
// more. To go down to a smaller COUNT, remove the old ones first (see the main README).

import http from "k6/http";
import { fail } from "k6";

const COUNT = parseInt(__ENV.COUNT || "10000", 10);
const BATCH = parseInt(__ENV.BATCH || "500", 10);
const BACKENDS = {
  Elasticsearch: __ENV.ES_URL || "http://search_es_bench:8889",
  Postgres: __ENV.SQL_URL || "http://search_sql_service:8890",
};

const IMAGE = "https://cdn.hstatic.net/products/1000288298/11498_dsc05320_47c7abb602c949308c1f2bc50c3af657_master.jpg";
const CATEGORIES = [
  { id: 1, name: "PCGAMING", titles: ["PC Gaming", "PC chơi game"] },
  { id: 2, name: "PCDESIGN", titles: ["PC đồ họa", "PC thiết kế"] },
  { id: 3, name: "PCWORK", titles: ["PC văn phòng", "PC làm việc"] },
];
const BRANDS = ["ASUS", "MSI", "Gigabyte", "Dell", "HP", "Lenovo", "Acer", "Corsair", "NZXT", "DDStore"];
const SERIES = ["ROG Strix", "TUF", "Predator", "Legion", "Aorus", "Inspiron", "Pavilion", "ThinkCentre", "Vengeance", "Trident"];
const CPUS = [
  "Core i3-12100F", "Core i5-12400F", "Core i5-13600K", "Core i7-13700K", "Core i9-14900K",
  "Ryzen 5 5600X", "Ryzen 5 7600", "Ryzen 7 7800X3D", "Ryzen 9 7950X",
];
const GPUS = [
  "GTX 1660 Super", "RTX 3060", "RTX 4060", "RTX 4060 Ti", "RTX 4070 Super", "RTX 4080 Super", "RTX 4090",
  "RX 6600", "RX 7800 XT",
];
const RAM = ["8GB DDR4", "16GB DDR4", "16GB DDR5", "32GB DDR5", "64GB DDR5"];
const SSD = ["256GB", "512GB", "1TB", "2TB"];
const EXTRAS = [
  "Tản nhiệt nước AIO 240mm",
  "Nguồn 750W chuẩn 80 Plus Gold",
  "Bảo hành chính hãng 36 tháng",
  "Miễn phí lắp đặt tại Hà Nội và TP.HCM",
  "Vỏ case kính cường lực có đèn RGB",
  "Kèm bàn phím và chuột không dây",
  "Kèm màn hình 27 inch 2K 165Hz",
  "Hỗ trợ trả góp lãi suất 0%",
];

// mulberry32: the same stream for the same seed, unlike Math.random.
function randomFor(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function product(number) {
  const random = randomFor(number + 1);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const category = pick(CATEGORIES);
  const brand = pick(BRANDS);
  const cpu = pick(CPUS);
  const gpu = pick(GPUS);
  const ram = pick(RAM);
  const ssd = pick(SSD);
  // Every name holds a word no other product has, for looking up one product.
  const code = `DD${String(number).padStart(5, "0")}`;
  const createdAt = new Date(Date.UTC(2026, 0, 1) + Math.floor(random() * 300) * 86400000).toISOString();

  return {
    id: `bbbb${number.toString(16).padStart(20, "0")}`,
    name: `${pick(category.titles)} ${brand} ${pick(SERIES)} ${cpu} ${gpu} ${code}`,
    description:
      `Bộ máy tính cấu hình ${cpu}, card đồ họa ${gpu}, RAM ${ram}, SSD NVMe ${ssd}. ` +
      `${pick(EXTRAS)}. ${pick(EXTRAS)}. Phù hợp cho nhu cầu làm việc và giải trí hằng ngày.`,
    brand,
    cate: { id: category.id, name: category.name },
    price: (800 + Math.floor(random() * 14000)) * 10000,
    type: random() < 0.9 ? "standard" : "composite",
    state: random() < 0.9 ? 0 : 1,
    images: [{ url: IMAGE, role: "thumbnail" }],
    created_at: createdAt,
    updated_at: createdAt,
  };
}

export const options = {
  scenarios: { seed: { executor: "per-vu-iterations", vus: 1, iterations: 1, maxDuration: "30m" } },
};

export default function () {
  // Built once and before the clock starts, so both sides get the same bytes and neither pays for it.
  const batches = [];
  for (let start = 0; start < COUNT; start += BATCH) {
    const batch = [];
    for (let i = start; i < Math.min(start + BATCH, COUNT); i++) {
      batch.push(product(i));
    }
    batches.push(JSON.stringify(batch));
  }

  const headers = { "Content-Type": "application/json" };
  for (const [label, url] of Object.entries(BACKENDS)) {
    let elapsed = 0;
    for (const body of batches) {
      const res = http.post(`${url}/search/products/bulk`, body, { headers, timeout: "120s" });
      if (res.status !== 200) {
        fail(`${label}: bulk returned ${res.status}: ${String(res.body).slice(0, 300)}`);
      }
      elapsed += res.timings.duration;
    }

    // Every name has "PC" in it, so this counts them all.
    const check = http.post(
      `${url}/search/products/search`,
      JSON.stringify({ state: { current: 1, resultsPerPage: 0, searchTerm: "pc" } }),
      { headers }
    );
    const total = check.json("pagination.total");
    console.log(`${label}: wrote ${COUNT} products in ${(elapsed / 1000).toFixed(2)} s, now holds ${total}`);
    if (total !== COUNT) {
      fail(`${label} holds ${total} products, not ${COUNT}`);
    }
  }
}
