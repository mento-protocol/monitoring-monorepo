// Preload for tier2-light-forensic.test.mjs: an in-memory Redis and Arkham.
// Unexpected requests fail closed.
import { readFileSync, writeFileSync } from "node:fs";

const file = process.env.TIER2_OFFLINE_STATE;
const state = JSON.parse(readFileSync(file, "utf8"));
const respond = (data, status = 200) =>
  new Response(JSON.stringify(data), { status });
const isArkham = (entry) =>
  entry.source === "arkham" || entry.tags?.includes("arkham");

function run([command, ...args]) {
  if (command === "EVAL") {
    // Same decision as REFRESH_IF_UNCHANGED_SCRIPT, for one row.
    const [, , key, field, expected, value] = args;
    const current = state[key][field];
    const unchanged =
      current && isArkham(current) && (current.updatedAt ?? "") === expected;
    if (unchanged) state[key][field] = JSON.parse(value);
    return unchanged ? [] : [field];
  }
  const [key, field, value] = args;
  if (command === "HGET") {
    if (state.failLabelReread) throw new Error("connection reset");
    const row = state[key][field];
    if (state.refreshAfterReread)
      state[key][field] = { ...row, updatedAt: `${row.updatedAt}+` };
    return row ? JSON.stringify(row) : null;
  }
  if (command === "HSETNX" && state[key][field]) return 0;
  state[key][field] = JSON.parse(value);
  return 1;
}

globalThis.setTimeout = (
  (original) => (fn) =>
    original(fn, 0)
)(globalThis.setTimeout);
globalThis.fetch = async (url, init) => {
  const target = String(url);
  if (target.endsWith("/v1/graphql")) return respond({ data: { rows: [] } });
  if (target === "https://redis.invalid/hgetall/labels") {
    const result = Object.entries(state.labels)
      .filter(([, value]) => value)
      .flatMap(([field, value]) => [field, JSON.stringify(value)]);
    Object.assign(state.labels, state.editedAfterFirstRead);
    return respond({ result });
  }
  if (target === "https://redis.invalid/hkeys/intel_deep")
    return respond({ result: Object.keys(state.intel_deep) });
  if (target.startsWith("https://redis.invalid/hexists/intel_deep/"))
    return respond({
      result: target.split("/").at(-1) in state.intel_deep ? 1 : 0,
    });
  if (target === "https://redis.invalid/pipeline")
    return respond(JSON.parse(init.body).map((c) => ({ result: run(c) })));
  if (target.startsWith("https://api.arkm.com/counterparties/")) {
    Object.assign(state.labels, state.editedMeanwhile);
    const status =
      state.failing && !target.includes(state.failing)
        ? 200
        : state.counterpartiesStatus;
    return status === 200 ? respond({ ethereum: [] }) : respond({}, status);
  }
  if (target.startsWith("https://api.arkm.com/intelligence/address_enriched/"))
    return respond({
      ethereum: {
        arkhamLabel: { name: "Arkham name" },
        populatedTags: [{ id: "derived-tag" }],
      },
    });
  if (target.startsWith("https://api.arkm.com/intelligence/"))
    return respond({}, 404);
  throw new Error(`Unexpected offline request ${target}`);
};
process.on("exit", () => writeFileSync(file, JSON.stringify(state)));
