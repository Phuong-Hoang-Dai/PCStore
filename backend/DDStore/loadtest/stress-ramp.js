// Raises the request rate step by step until the system stops keeping up, then reports the last
// rate it handled within the limits and what went wrong at the next one.
//
// The rate is fixed by the test (an open model): a slow system keeps getting the same requests per
// second, as it would from real customers, instead of the test slowing down along with it.
//
// Start the stack detached (docker compose up -d), or the run measures your terminal: with an
// attached docker compose up every log line also goes to it, and once it falls behind, the services
// block writing their logs and stop answering (at about 200 req/s when this was measured).
//
// Run from backend/DDStore with the stack up (k6 runs in Docker, on the compose network):
//   bash:       docker run --rm -i --network ddstore_default -e BASE_URL=http://api_gateway:10000/api/v1 grafana/k6:2.2.0 run - < loadtest/stress-ramp.js
//   PowerShell: Get-Content loadtest/stress-ramp.js -Raw | docker run --rm -i --network ddstore_default -e BASE_URL=http://api_gateway:10000/api/v1 grafana/k6:2.2.0 run -
// Options, as -e NAME=value:
//   PROFILE                   what to send, see PROFILES: mix (default), browse, account, order
//   START_RATE, STEP_RATE, MAX_RATE   requests per second (defaults 200, 200, 4000)
//   HOLD_SECONDS, RAMP_SECONDS   time at each rate and to reach it (defaults 60, 5); a short hold can
//                             pass a rate that only fails once a buffer has filled up
//   MAX_P95_MS, MAX_ERROR_PERCENT, MAX_SHORTFALL_PERCENT   the limits of a good step (defaults 1000,
//                             1, 2); shortfall is how far the rate served fell below the target
//   ABORT_AFTER               stop once this many requests failed or couldn't start (default 5000)
//   TIMEOUT, MAX_VUS          per request, and how many can be in flight (defaults 10s, 1000)
//   USERS                     how many temporary accounts to use (default 20)
//   PRODUCT_ID                send every order to this product, to test one contended stock row
//   ADMIN_NAME, ADMIN_PASSWORD   only for mix and order (default: the seeded admin1)
// Watch it live in Grafana (http://localhost:3000): the report gives the rate, Grafana shows which
// service got slow first. Stopping early (exit code 99) is how a run that found the limit ends.
//
// browse sends no login. The others create temporary accounts (k6_<run>_<n>) and delete them at the
// end. mix and order also log in as admin to add the stock the run could need, and to cancel the
// run's orders afterwards. The added stock stays on the products, but the next run only adds what
// is missing, and the cancelled orders stay in the database.
// Guest checkout and payment are left out: they would mostly measure Stripe's test-mode rate limit.

import http from "k6/http";
import exec from "k6/execution";
import { fail, sleep } from "k6";
import { Counter, Gauge } from "k6/metrics";

function intOption(name, fallback) {
  return parseInt(__ENV[name] || `${fallback}`, 10);
}

const BASE_URL = __ENV.BASE_URL || "http://localhost:9999/api/v1";
const PROFILE = __ENV.PROFILE || "mix";
const ADMIN_NAME = __ENV.ADMIN_NAME || "admin1";
const ADMIN_PASSWORD = __ENV.ADMIN_PASSWORD || "admin01";
const TIMEOUT = __ENV.TIMEOUT || "10s";
const START_RATE = intOption("START_RATE", 200);
const STEP_RATE = intOption("STEP_RATE", 200);
const MAX_RATE = intOption("MAX_RATE", 4000);
const HOLD_SECONDS = intOption("HOLD_SECONDS", 60);
const RAMP_SECONDS = intOption("RAMP_SECONDS", 5);
const MAX_P95_MS = intOption("MAX_P95_MS", 1000);
const MAX_ERROR_PERCENT = intOption("MAX_ERROR_PERCENT", 1);
const MAX_SHORTFALL_PERCENT = intOption("MAX_SHORTFALL_PERCENT", 2);
const ABORT_AFTER = intOption("ABORT_AFTER", 5000);
const MAX_VUS = intOption("MAX_VUS", 1000);
const USERS = intOption("USERS", 20);

// How long the system has to answer normally again once the load stops.
const RECOVERY_TIMEOUT_SECONDS = 120;

// Mirrors model.Cancelled in order_service.
const CANCELLED = 4;

// How many of every 100 requests are of each kind. browse, account and order each load one part of
// the system, so running them separately shows which part sets the limit of mix.
const PROFILES = {
  mix: {
    "product list": 30,
    "product detail": 35,
    "products by category": 10,
    "category list": 10,
    "my account": 5,
    "order history": 4,
    "place order": 5,
    login: 1,
  },
  browse: { "product list": 40, "product detail": 40, "products by category": 10, "category list": 10 },
  account: { "my account": 60, "order history": 30, login: 10 },
  order: { "place order": 100 },
};

const WEIGHTS = PROFILES[PROFILE];
if (!WEIGHTS) {
  throw new Error(`unknown PROFILE ${PROFILE}, expected one of ${Object.keys(PROFILES).join(", ")}`);
}
const DECK = Object.entries(WEIGHTS).flatMap(([name, weight]) => Array(weight).fill(name));

const RATES = [];
for (let rate = START_RATE; rate <= MAX_RATE; rate += STEP_RATE) {
  RATES.push(rate);
}
const PERIOD_SECONDS = RAMP_SECONDS + HOLD_SECONDS;

const failedRequests = new Counter("failed_requests");
const rampElapsed = new Gauge("ramp_elapsed_seconds");
const recoverySeconds = new Gauge("recovery_seconds");
const stockLost = new Gauge("stock_lost");

const thresholds = {
  // Past this the system is clearly broken, and more load would only slow the cleanup down.
  failed_requests: [{ threshold: `count<${ABORT_AFTER}`, abortOnFail: true }],
  dropped_iterations: [{ threshold: `count<${ABORT_AFTER}`, abortOnFail: true }],
};
// k6 only reports a tagged metric if a threshold names it; these thresholds can't fail.
for (const rate of RATES) {
  thresholds[`http_req_duration{step:${rate}}`] = ["max>=0"];
  thresholds[`http_req_failed{step:${rate}}`] = ["rate>=0"];
}
for (const name of Object.keys(WEIGHTS)) {
  thresholds[`http_req_duration{name:${name}}`] = ["max>=0"];
  thresholds[`http_req_failed{name:${name}}`] = ["rate>=0"];
}

export const options = {
  scenarios: {
    ramp: {
      executor: "ramping-arrival-rate",
      timeUnit: "1s",
      preAllocatedVUs: Math.min(MAX_VUS, 200),
      maxVUs: MAX_VUS,
      stages: RATES.flatMap((rate) => [
        { target: rate, duration: `${RAMP_SECONDS}s` },
        { target: rate, duration: `${HOLD_SECONDS}s` },
      ]),
    },
  },
  setupTimeout: "2m",
  teardownTimeout: "30m",
  batchPerHost: 20,
  thresholds,
  summaryTrendStats: ["med", "p(95)", "p(99)", "max"],
};

const jsonHeaders = { "Content-Type": "application/json" };

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

// The gateway reads the JWT from the access_token cookie.
function auth(token, params = {}) {
  return { ...params, headers: { ...jsonHeaders, Cookie: `access_token=${token}` } };
}

// Its own cookie jar: the VU's would send this login's token along with every later request.
function loginRequest(user, params = {}) {
  return http.post(`${BASE_URL}/user/login`, JSON.stringify({ name: user.name, password: user.password }), {
    ...params,
    headers: jsonHeaders,
    jar: new http.CookieJar(),
  });
}

function login(name, password) {
  const res = loginRequest({ name, password });
  const cookie = res.cookies.access_token;
  if (res.status !== 200 || !cookie || cookie.length === 0) {
    fail(`login as ${name}: ${res.status} ${res.body}`);
  }
  return cookie[0].value;
}

// The paths and limits are the ones the storefront uses.
const REQUESTS = {
  "product list": (_, params) => http.get(`${BASE_URL}/product?limit=10&offset=0`, params),
  "product detail": (data, params) => http.get(`${BASE_URL}/product/${pick(data.products)}`, params),
  "products by category": (data, params) => http.get(`${BASE_URL}/product/category/${pick(data.categories)}`, params),
  "category list": (_, params) => http.get(`${BASE_URL}/category`, params),
  "my account": (data, params) => http.get(`${BASE_URL}/user/me`, auth(pick(data.users).token, params)),
  "order history": (data, params) =>
    http.get(`${BASE_URL}/order/history?limit=10&offset=0`, auth(pick(data.users).token, params)),
  "place order": (data, params) =>
    http.post(
      `${BASE_URL}/order`,
      JSON.stringify({ data: [{ productId: pick(data.orderProducts), quantity: 1 }] }),
      auth(pick(data.users).token, params)
    ),
  login: (data, params) => loginRequest(pick(data.users), params),
};

function getStock(admin, productIds) {
  const res = http.get(`${BASE_URL}/stock?ids=${productIds.join(",")}`, auth(admin));
  return res.json("data") || [];
}

// Adds what is missing for every order the run could place, so failures come from the load, not
// from running out, and returns the total stock once they are all cancelled.
function topUpStock(admin, productIds) {
  const requests = RATES.reduce((sum, rate) => sum + rate * PERIOD_SECONDS, 0);
  const orders = (requests * WEIGHTS["place order"]) / DECK.length;
  const needed = Math.ceil(orders / productIds.length);

  const stocks = getStock(admin, productIds);
  let total = 0;
  for (const productId of productIds) {
    const row = stocks.find((s) => s.productId === productId);
    const have = row ? row.quantity : 0;
    total += Math.max(have, needed);
    if (have < needed) {
      const res = http.post(
        `${BASE_URL}/stock/${productId}/add`,
        JSON.stringify({ quantity: needed - have }),
        auth(admin)
      );
      if (res.status !== 200) {
        fail(`add stock to ${productId}: ${res.status} ${res.body}`);
      }
    }
  }
  return total;
}

function createUsers() {
  const runId = Date.now();
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const name = `k6_${runId}_${i}`;
    const password = `k6-${runId}`;
    const res = http.post(
      `${BASE_URL}/user`,
      JSON.stringify({ name, email: `k6-${runId}-${i}@example.com`, password }),
      { headers: jsonHeaders }
    );
    if (res.status !== 200) {
      fail(`create test user: ${res.status} ${res.body}`);
    }
    users.push({ id: res.json("data.id"), name, password, token: login(name, password) });
  }
  return users;
}

export function setup() {
  const products = (http.get(`${BASE_URL}/product?limit=10&offset=0`).json("data") || []).map((p) => p.id);
  const categories = (http.get(`${BASE_URL}/category`).json("data") || []).map((c) => c.id);
  if (products.length === 0 || categories.length === 0) {
    fail("the catalog is empty; start the stack so it seeds, or add products in /manage");
  }

  const data = { products, categories, users: [], admin: null, orderProducts: [], stockBaseline: 0 };
  if (PROFILE !== "browse") {
    data.users = createUsers();
  }
  if (WEIGHTS["place order"]) {
    data.admin = login(ADMIN_NAME, ADMIN_PASSWORD);
    data.orderProducts = __ENV.PRODUCT_ID ? [__ENV.PRODUCT_ID] : products;
    data.stockBaseline = topUpStock(data.admin, data.orderProducts);
  }

  console.log(
    `profile ${PROFILE}: ${START_RATE} to ${MAX_RATE} req/s in steps of ${STEP_RATE}, ${HOLD_SECONDS}s each, against ${BASE_URL}`
  );
  return data;
}

// The rate this moment of the ramp holds, or "ramp" while the rate is still changing, so a step's
// numbers only cover the time it was really at that rate.
function stepAt(elapsed) {
  if (elapsed % PERIOD_SECONDS < RAMP_SECONDS) {
    return "ramp";
  }
  return `${RATES[Math.floor(elapsed / PERIOD_SECONDS)]}`;
}

export default function (data) {
  const elapsed = (Date.now() - exec.scenario.startTime) / 1000;
  rampElapsed.add(elapsed);

  const name = pick(DECK);
  const res = REQUESTS[name](data, { tags: { name, step: stepAt(elapsed) }, timeout: TIMEOUT });

  if (res.status < 200 || res.status >= 400) {
    failedRequests.add(1);
    // About 1 in 100, not one line per failure.
    if (Math.random() < 0.01) {
      console.warn(`${name} failed: ${res.status} ${res.error} ${String(res.body).slice(0, 200)}`);
    }
  }
}

// Seconds until 5 probes in a row answer within the latency limit, or -1 if that never happens.
function secondsToRecover(data) {
  const paths = [["GET", `${BASE_URL}/product?limit=10&offset=0`, null, { timeout: "5s" }]];
  if (data.users.length > 0) {
    paths.push(["GET", `${BASE_URL}/order/history?limit=10&offset=0`, null, auth(data.users[0].token, { timeout: "5s" })]);
  }

  const started = Date.now();
  let healthySince = null;
  let healthy = 0;
  while ((Date.now() - started) / 1000 < RECOVERY_TIMEOUT_SECONDS) {
    const now = Date.now();
    if (http.batch(paths).every((r) => r.status === 200 && r.timings.duration < MAX_P95_MS)) {
      healthySince = healthySince || now;
      healthy++;
      if (healthy === 5) {
        return (healthySince - started) / 1000;
      }
    } else {
      healthySince = null;
      healthy = 0;
    }
    sleep(1);
  }
  return -1;
}

// Cancels the run's open orders, which gives their stock back, and returns how many there were.
function cancelOpenOrders(data) {
  let open = 0;
  for (const user of data.users) {
    const orders = http.get(`${BASE_URL}/order/history?limit=0`, auth(user.token)).json("data") || [];
    const active = orders.filter((o) => o.state !== CANCELLED);
    open += active.length;
    for (let i = 0; i < active.length; i += 20) {
      http.batch(active.slice(i, i + 20).map((o) => ["DELETE", `${BASE_URL}/order/${o.orderId}`, null, auth(data.admin)]));
    }
  }
  return open;
}

export function teardown(data) {
  const recovered = secondsToRecover(data);
  recoverySeconds.add(recovered);
  if (recovered < 0) {
    console.error(
      "the system did not recover, so the cleanup is skipped: the k6_ accounts stay, and order_service's sweep cancels their orders once it is back"
    );
    return;
  }

  if (data.admin) {
    // Orders still being processed when the run stopped can land after the first pass.
    for (let pass = 0; pass < 3 && cancelOpenOrders(data) > 0; pass++) {
      sleep(5);
    }
    const stock = getStock(data.admin, data.orderProducts).reduce((sum, s) => sum + s.quantity, 0);
    stockLost.add(data.stockBaseline - stock);
  }

  for (const user of data.users) {
    http.del(`${BASE_URL}/user/${user.id}`, null, auth(user.token));
  }
}

function pad(value, width) {
  return String(value).padStart(width);
}

function report(data) {
  const values = (name) => (data.metrics[name] ? data.metrics[name].values : {});
  const elapsed = values("ramp_elapsed_seconds").max || 0;

  const steps = [];
  RATES.forEach((rate, i) => {
    const results = values(`http_req_failed{step:${rate}}`);
    const requests = (results.passes || 0) + (results.fails || 0);
    // Less than the whole hold if the run stopped during this step.
    const held = Math.min(elapsed - (i * PERIOD_SECONDS + RAMP_SECONDS), HOLD_SECONDS);
    if (requests === 0 || held < 1) {
      return;
    }

    const latency = values(`http_req_duration{step:${rate}}`);
    const step = { rate, held, requests, served: requests / held, errors: results.rate * 100, latency };
    const shortfall = (1 - step.served / rate) * 100;
    step.problems = [];
    if (latency["p(95)"] > MAX_P95_MS) {
      step.problems.push(`p95 ${latency["p(95)"].toFixed(0)} ms is over ${MAX_P95_MS} ms`);
    }
    if (step.errors > MAX_ERROR_PERCENT) {
      step.problems.push(`${step.errors.toFixed(2)}% of requests failed`);
    }
    if (shortfall > MAX_SHORTFALL_PERCENT) {
      step.problems.push(`served only ${step.served.toFixed(0)} of ${rate} req/s`);
    }
    steps.push(step);
  });

  const lines = [
    "",
    `Stress ramp, profile ${PROFILE}. A step is good with p95 <= ${MAX_P95_MS} ms, errors <= ${MAX_ERROR_PERCENT}%, shortfall <= ${MAX_SHORTFALL_PERCENT}%.`,
    "",
    `${pad("target/s", 8)} ${pad("served/s", 8)} ${pad("errors", 7)} ${pad("p50 ms", 7)} ${pad("p95 ms", 7)} ${pad("p99 ms", 7)} ${pad("max ms", 7)} ${pad("held", 5)}  result`,
  ];
  for (const s of steps) {
    lines.push(
      `${pad(s.rate, 8)} ${pad(s.served.toFixed(1), 8)} ${pad(`${s.errors.toFixed(2)}%`, 7)} ` +
        `${pad(s.latency.med.toFixed(0), 7)} ${pad(s.latency["p(95)"].toFixed(0), 7)} ${pad(s.latency["p(99)"].toFixed(0), 7)} ` +
        `${pad(s.latency.max.toFixed(0), 7)} ${pad(`${s.held.toFixed(0)}s`, 5)}  ${s.problems.length > 0 ? s.problems.join("; ") : "good"}`
    );
  }

  const failed = values("failed_requests").count || 0;
  const dropped = values("dropped_iterations").count || 0;
  const stoppedEarly = failed >= ABORT_AFTER || dropped >= ABORT_AFTER;
  const firstBad = steps.findIndex((s) => s.problems.length > 0);
  const lastGood = firstBad === -1 ? steps[steps.length - 1] : steps[firstBad - 1];

  lines.push("");
  lines.push(lastGood ? `Last good rate: ${lastGood.rate} req/s` : "Last good rate: none; lower START_RATE");
  if (firstBad !== -1) {
    lines.push(`Broke at:       ${steps[firstBad].rate} req/s: ${steps[firstBad].problems.join("; ")}`);
  } else if (stoppedEarly) {
    const rate = RATES[Math.min(Math.floor(elapsed / PERIOD_SECONDS), RATES.length - 1)];
    lines.push(`Broke at:       the ramp up to ${rate} req/s`);
  } else {
    lines.push(`Broke at:       nothing up to ${MAX_RATE} req/s; raise MAX_RATE to go further`);
  }
  if (stoppedEarly) {
    lines.push(`Stopped early:  ${failed} failed requests, ${dropped} that couldn't start (ABORT_AFTER=${ABORT_AFTER})`);
  }

  const recovered = values("recovery_seconds").value;
  if (recovered !== undefined) {
    lines.push(
      recovered < 0
        ? `Recovery:       not within ${RECOVERY_TIMEOUT_SECONDS} s; check docker compose ps and the service logs`
        : `Recovery:       ${recovered.toFixed(0)} s after the load stopped`
    );
  }
  const lost = values("stock_lost").value;
  if (lost !== undefined) {
    lines.push(lost === 0 ? "Stock:          every reserved unit came back" : `Stock:          ${lost} reserved units did not come back`);
  }

  lines.push("", "By request, over the whole run:", `${pad("", 22)} ${pad("errors", 7)} ${pad("p95 ms", 7)} ${pad("max ms", 7)}`);
  for (const name of Object.keys(WEIGHTS)) {
    const results = values(`http_req_failed{name:${name}}`);
    const latency = values(`http_req_duration{name:${name}}`);
    if ((results.passes || 0) + (results.fails || 0) > 0) {
      lines.push(
        `${name.padEnd(22)} ${pad(`${(results.rate * 100).toFixed(2)}%`, 7)} ${pad(latency["p(95)"].toFixed(0), 7)} ${pad(latency.max.toFixed(0), 7)}`
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function handleSummary(data) {
  return { stdout: report(data) };
}
