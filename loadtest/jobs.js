import http from "k6/http";
import { check } from "k6";
import exec from "k6/execution";

const rate = Number(__ENV.RATE ?? "5");
if (!Number.isInteger(rate) || rate < 1 || rate > 50) {
  throw new Error("RATE must be an integer from 1 to 50 requests per second");
}

const duration = /^(\d+)(s|m)$/.exec(__ENV.DURATION ?? "1m");
const seconds = duration && Number(duration[1]) * (duration[2] === "m" ? 60 : 1);
if (!seconds || seconds < 10 || seconds > 600) {
  throw new Error("DURATION must be 10–600 seconds in whole seconds or minutes (30s, 2m)");
}

const baseUrl = (__ENV.BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
if (!/^https?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(baseUrl)) {
  throw new Error("BASE_URL must be an HTTP(S) URL without credentials, query or fragment");
}

const unit = seconds * 100;
export const options = {
  scenarios: {
    jobs: {
      executor: "ramping-arrival-rate",
      startRate: 0,
      timeUnit: "1s",
      preAllocatedVUs: 2 * rate,
      gracefulStop: "6s",
      stages: [
        { duration: `${2 * unit}ms`, target: rate }, // Warm-up
        { duration: `${5 * unit}ms`, target: rate }, // Steady
        { duration: `${unit}ms`, target: 2 * rate }, // Peak ramp
        { duration: `${unit}ms`, target: 2 * rate }, // Peak plateau
        { duration: `${unit}ms`, target: 0 }, // Ramp-down
      ],
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<1000"],
    checks: ["rate>0.99"],
    dropped_iterations: ["count==0"],
  },
};

http.setResponseCallback(http.expectedStatuses(200, 202));

export function setup() {
  const health = http.get(`${baseUrl}/health`, {
    redirects: 0,
    timeout: "3s",
  });

  if (health.status !== 200) {
    throw new Error(
      `API health check failed: expected 200, got ${health.status} at ${baseUrl}/health`,
    );
  }

  const run = Date.now();
  console.log(`Load run ID: ${run}`);
  return run;
}

export default function submitJob(run) {
  const job =
    exec.scenario.iterationInTest % 5 === 4
      ? { type: "csv_stats", payload: { csv: `label,value\nk6-${run},10\nb,20\nc,30\n` } }
      : { type: "sum", payload: { numbers: [run, run + 1000] } };

  const response = http.post(`${baseUrl}/jobs`, JSON.stringify(job), {
    headers: { "Content-Type": "application/json" },
    redirects: 0,
    timeout: "5s",
  });
  check(response, { "POST /jobs returned 202": (res) => res.status === 202 });
}
