#!/usr/bin/env node

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  QuotaStopError,
  chooseSamplePages,
  compareSample,
  countRows,
  createGraphqlClient,
  diffSchemas,
  isAfterAnchor,
  listEntities,
  listTouchedIds,
  parseArgs,
  renderText,
  runDataCheck,
  summarizeMeta,
  valuesEqual,
  verifyCount,
} from "./indexer-data-check.mjs";

// ── Schema fixtures ──────────────────────────────────────────────────────────

const scalar = (name) => ({ kind: "SCALAR", name, ofType: null });
const object = (name) => ({ kind: "OBJECT", name, ofType: null });
const input = (name) => ({ kind: "INPUT_OBJECT", name, ofType: null });
const nonNull = (ofType) => ({ kind: "NON_NULL", name: null, ofType });
const list = (ofType) => ({ kind: "LIST", name: null, ofType });
const field = (name, type, args = []) => ({ name, type, args });
const arg = (name, type) => ({ name, type });

function tableFields(name) {
  return [
    field(name, nonNull(list(nonNull(object(name)))), [
      arg("where", input(`${name}_bool_exp`)),
      arg("limit", scalar("Int")),
    ]),
    field(`${name}_by_pk`, object(name), [
      arg("id", nonNull(scalar("String"))),
    ]),
  ];
}

function buildSchema({ swapAmountType = "numeric", extraType = false } = {}) {
  const types = [
    {
      kind: "OBJECT",
      name: "query_root",
      fields: [
        ...tableFields("Swap"),
        ...tableFields("Pool"),
        ...tableFields("chain_metadata"),
        field("_meta", nonNull(list(nonNull(object("_meta"))))),
      ],
    },
    {
      kind: "OBJECT",
      name: "Swap",
      fields: [
        field("id", nonNull(scalar("String"))),
        field("chainId", nonNull(scalar("Int"))),
        field("blockNumber", nonNull(scalar("numeric"))),
        field("amount", nonNull(scalar(swapAmountType))),
        field("pool", object("Pool")),
      ],
    },
    {
      kind: "OBJECT",
      name: "Pool",
      fields: [
        field("id", nonNull(scalar("String"))),
        field("chainId", nonNull(scalar("Int"))),
        field("updatedAtBlock", nonNull(scalar("numeric"))),
        field("reserves", scalar("jsonb"), [arg("path", scalar("String"))]),
        field("swaps", nonNull(list(nonNull(object("Swap")))), [
          arg("where", input("Swap_bool_exp")),
        ]),
      ],
    },
    {
      kind: "OBJECT",
      name: "chain_metadata",
      fields: [field("id", nonNull(scalar("String")))],
    },
    {
      kind: "ENUM",
      name: "order_by",
      enumValues: [{ name: "asc" }, { name: "desc" }],
    },
    { kind: "OBJECT", name: "__Schema", fields: [] },
  ];
  if (extraType) types.push({ kind: "SCALAR", name: "uuid" });
  return { queryType: { name: "query_root" }, types };
}

// ── Fake GraphQL endpoint ────────────────────────────────────────────────────

function matches(row, where) {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    if (key === "_or") return condition.some((branch) => matches(row, branch));
    return Object.entries(condition).every(([operator, expected]) => {
      const value = row[key];
      if (operator === "_eq") return value === expected;
      if (operator === "_lte") return Number(value) <= Number(expected);
      if (operator === "_gt") return Number(value) > Number(expected);
      if (operator === "_in") return expected.includes(value);
      throw new Error(`fake endpoint: unsupported operator ${operator}`);
    });
  });
}

function fakeEndpoint({ label, schema, meta, tables, quotaAfter = Infinity }) {
  let requests = 0;
  const calls = [];
  return {
    label,
    endpoint: `https://${label}.example/v1/graphql`,
    requestCount: () => requests,
    calls,
    async request(query, variables = {}) {
      requests += 1;
      const name = query.match(/query (\w+)/)[1];
      calls.push(name);
      if (requests > quotaAfter) {
        throw new QuotaStopError(
          `${label} reported a rate limit or quota (HTTP 429)`,
        );
      }
      if (name === "DataCheckSchema") return { __schema: schema };
      if (name === "DataCheckMeta") return { _meta: meta };
      const entity = query.match(/rows: (\w+)\(/)[1];
      const rows = (tables[entity] ?? [])
        .filter((row) => matches(row, variables.where))
        .sort((left, right) => left.id.localeCompare(right.id));
      if (name === "DataCheckProbe") {
        return { rows: rows.slice(variables.offset, variables.offset + 1) };
      }
      if (
        name === "DataCheckSample" ||
        name === "DataCheckTouched" ||
        name === "DataCheckHeld"
      ) {
        const offset = variables.offset ?? 0;
        return { rows: rows.slice(offset, offset + variables.limit) };
      }
      if (name === "DataCheckRows") return { rows };
      throw new Error(`fake endpoint: unexpected query ${name}`);
    },
  };
}

const META = [
  {
    chainId: 42220,
    startBlock: 100,
    progressBlock: 500,
    isReady: true,
    readyAt: "t",
    eventsProcessed: 9,
  },
  {
    chainId: 143,
    startBlock: 200,
    progressBlock: 900,
    isReady: true,
    readyAt: "t",
    eventsProcessed: 7,
  },
];

function swaps(count, { chainId = 42220, startBlock = 110 } = {}) {
  return Array.from({ length: count }, (_, index) => ({
    id: `${chainId}_${String(index).padStart(4, "0")}`,
    chainId,
    blockNumber: String(startBlock + index),
    amount: String(1000 + index),
  }));
}

function tablesFixture() {
  return {
    Swap: [...swaps(40), ...swaps(12, { chainId: 143, startBlock: 300 })],
    Pool: [
      {
        id: "pool-a",
        chainId: 42220,
        updatedAtBlock: "450",
        reserves: { a: 1, b: 2 },
      },
      { id: "pool-b", chainId: 143, updatedAtBlock: "800", reserves: null },
    ],
  };
}

const ARGS = parseArgs([
  "--candidate",
  "https://candidate.example/v1/graphql",
  "--reference",
  "https://reference.example/v1/graphql",
  "--sample",
  "30",
]);

function endpoints({
  candidateTables,
  referenceTables,
  referenceMeta = META,
  candidateMeta = META,
  referenceSchema,
  quotaAfter,
} = {}) {
  return {
    candidate: fakeEndpoint({
      label: "candidate",
      schema: buildSchema(),
      meta: candidateMeta,
      tables: candidateTables ?? tablesFixture(),
    }),
    reference: fakeEndpoint({
      label: "reference",
      schema: referenceSchema ?? buildSchema(),
      meta: referenceMeta,
      tables: referenceTables ?? tablesFixture(),
      quotaAfter,
    }),
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

test("parseArgs reads flags and validates values", () => {
  const args = parseArgs([
    "--candidate=https://a.example/v1/graphql",
    "--reference",
    "http://localhost:8080/v1/graphql",
    "--sample=50",
    "--rps",
    "2.5",
    "--entities",
    "Pool, Swap,",
    "--allow-syncing",
    "-j",
  ]);
  assert.equal(args.candidate, "https://a.example/v1/graphql");
  assert.equal(args.sample, 50);
  assert.equal(args.rps, 2.5);
  assert.deepEqual(args.entities, ["Pool", "Swap"]);
  assert.equal(args.allowSyncing, true);
  assert.equal(args.json, true);
  assert.equal(parseArgs(["--help"]).help, true);

  const base = [
    "--candidate",
    "https://a.example",
    "--reference",
    "https://b.example",
  ];
  assert.throws(
    () => parseArgs(["--reference", "https://b.example"]),
    /--candidate is required/,
  );
  assert.throws(
    () => parseArgs([...base, "--sample", "0"]),
    /positive integer/,
  );
  assert.throws(() => parseArgs([...base, "--sample", "1001"]), /up to 1000/);
  assert.throws(() => parseArgs([...base, "--rps", "-1"]), /positive number/);
  assert.throws(() => parseArgs([...base, "--rps"]), /needs a value/);
  assert.throws(() => parseArgs([...base, "--bogus"]), /Unexpected argument/);
  assert.throws(
    () =>
      parseArgs([
        "--candidate",
        "ftp://a.example",
        "--reference",
        "https://b.example",
      ]),
    /http or https/,
  );
});

test("countRows finds exact counts in about 2 log2(n) probes", async () => {
  for (const total of [
    0, 1, 2, 3, 5, 8, 999, 1000, 1023, 1024, 1025, 123_457,
  ]) {
    let probes = 0;
    const count = await countRows(async (offset) => {
      probes += 1;
      return offset < total;
    });
    assert.equal(count, total, `count for ${total}`);
    assert.ok(
      probes <= 2 * Math.ceil(Math.log2(total + 1)) + 2,
      `probes for ${total}: ${probes}`,
    );
  }
});

test("verifyCount confirms a count with at most two probes", async () => {
  const probeFor = (total, seen) => async (offset) => {
    seen.push(offset);
    return offset < total;
  };
  const seen = [];
  assert.equal(await verifyCount(probeFor(10, seen), 10), true);
  assert.deepEqual(seen, [9, 10]);
  assert.equal(await verifyCount(probeFor(11, []), 10), false);
  assert.equal(await verifyCount(probeFor(9, []), 10), false);
  const zero = [];
  assert.equal(await verifyCount(probeFor(0, zero), 0), true);
  assert.deepEqual(zero, [0]);
  assert.equal(await verifyCount(probeFor(1, []), 0), false);
});

test("diffSchemas reports type, field and enum differences", () => {
  assert.deepEqual(diffSchemas(buildSchema(), buildSchema()), []);
  assert.deepEqual(
    diffSchemas(buildSchema({ swapAmountType: "String" }), buildSchema()),
    ["Swap field amount: type or arguments differ"],
  );
  assert.deepEqual(
    diffSchemas(buildSchema({ extraType: true }), buildSchema()),
    ["type uuid: only on candidate"],
  );
  const reference = buildSchema();
  reference.types.find((type) => type.name === "order_by").enumValues.pop();
  assert.deepEqual(diffSchemas(buildSchema(), reference), [
    "order_by: enum values differ",
  ]);
});

test("listEntities keeps tables with _by_pk and selects scalar fields", () => {
  const entities = listEntities(buildSchema());
  assert.deepEqual(
    entities.map((entity) => entity.name),
    ["Pool", "Swap"],
  );
  const [pool, swap] = entities;
  assert.equal(pool.anchored, false);
  assert.deepEqual(pool.fields, [
    "id",
    "chainId",
    "updatedAtBlock",
    "reserves",
  ]);
  assert.equal(swap.anchored, true);
  assert.equal(swap.whereType, "Swap_bool_exp");
  assert.deepEqual(swap.fields, ["id", "chainId", "blockNumber", "amount"]);
  assert.deepEqual(
    listEntities(buildSchema(), ["Swap"]).map((entity) => entity.name),
    ["Swap"],
  );
  assert.throws(
    () => listEntities(buildSchema(), ["Nope"]),
    /Unknown entities: Nope/,
  );
});

test("summarizeMeta anchors each chain at the lower progress block", () => {
  const reference = META.map((row) => ({
    ...row,
    progressBlock: row.progressBlock + 5,
  }));
  const summary = summarizeMeta(META, reference, { allowSyncing: false });
  assert.equal(summary.ok, true);
  assert.deepEqual(summary.anchors, { 143: 900, 42220: 500 });

  const syncing = META.map((row) => ({ ...row, isReady: false }));
  assert.equal(summarizeMeta(syncing, META, { allowSyncing: false }).ok, false);
  assert.equal(summarizeMeta(syncing, META, { allowSyncing: true }).ok, true);

  const shifted = META.map((row) => ({
    ...row,
    startBlock: row.startBlock + 1,
  }));
  assert.match(
    summarizeMeta(META, shifted, { allowSyncing: false }).errors[0],
    /start block/,
  );
  assert.match(
    summarizeMeta(META.slice(0, 1), META, { allowSyncing: false }).errors[0],
    /missing from the candidate _meta/,
  );
});

test("isAfterAnchor reads block fields against the row's chain anchor", () => {
  const anchors = { 42220: 500, 143: 900 };
  assert.equal(
    isAfterAnchor({ chainId: 42220, blockNumber: "501" }, anchors),
    true,
  );
  assert.equal(
    isAfterAnchor({ chainId: 42220, blockNumber: "500" }, anchors),
    false,
  );
  assert.equal(
    isAfterAnchor({ chainId: 143, updatedAtBlock: 600 }, anchors),
    false,
  );
  assert.equal(
    isAfterAnchor({ chainId: 42220, lastUpdatedBlock: "600" }, anchors),
    true,
  );
  assert.equal(
    isAfterAnchor({ chainId: 42220, blockTimestamp: "9999999" }, anchors),
    false,
  );
  // Rows without a chainId use the highest anchor.
  assert.equal(isAfterAnchor({ sampledAtBlock: "800" }, anchors), false);
  assert.equal(isAfterAnchor({ sampledAtBlock: "901" }, anchors), true);
  assert.equal(isAfterAnchor({ blockNumber: "1" }, {}), false);
});

test("valuesEqual and compareSample", () => {
  assert.equal(valuesEqual("12", 12), true);
  assert.equal(valuesEqual(1.5, "1.5"), true);
  assert.equal(valuesEqual("12", "12.0"), false);
  assert.equal(valuesEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }), true);
  assert.equal(valuesEqual(null, undefined), true);
  assert.equal(valuesEqual(null, 0), false);

  const anchors = { 42220: 500 };
  const candidate = [
    { id: "a", chainId: 42220, blockNumber: "100", amount: "1" },
    { id: "b", chainId: 42220, blockNumber: "100", amount: "2" },
    { id: "c", chainId: 42220, blockNumber: "100", amount: "3" },
    { id: "d", chainId: 42220, blockNumber: "600", amount: "4" },
  ];
  const reference = [
    { id: "a", chainId: 42220, blockNumber: "100", amount: "1" },
    { id: "b", chainId: 42220, blockNumber: "100", amount: "20" },
  ];
  const result = compareSample(candidate, reference, anchors);
  assert.equal(result.checked, 4);
  assert.equal(result.matched, 1);
  assert.equal(result.skippedAfterAnchor, 1);
  assert.deepEqual(result.mismatches, [
    {
      id: "b",
      reason: "fields differ",
      fields: [{ field: "amount", candidate: "2", reference: "20" }],
    },
    { id: "c", reason: "missing on reference" },
  ]);
});

test("chooseSamplePages covers small tables and stays in bounds", () => {
  assert.deepEqual(chooseSamplePages(0, 100), []);
  assert.deepEqual(chooseSamplePages(40, 100), [{ offset: 0, limit: 40 }]);
  const low = chooseSamplePages(1000, 100, () => 0);
  assert.equal(low.length, 4);
  assert.ok(low.every((page) => page.offset === 0 && page.limit === 25));
  const high = chooseSamplePages(1000, 100, () => 0.999_999);
  assert.ok(high.every((page) => page.offset === 975));
  assert.deepEqual(
    chooseSamplePages(1000, 10, () => 0.5),
    [{ offset: 495, limit: 10 }],
  );
});

function fakeClock() {
  let time = 0;
  const sleeps = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
  };
}

function fakeFetch(responses) {
  const queue = [...responses];
  return async () => {
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return {
      status: next.status,
      ok: next.status >= 200 && next.status < 300,
      text: async () =>
        typeof next.body === "string" ? next.body : JSON.stringify(next.body),
    };
  };
}

test("createGraphqlClient rate-limits each endpoint", async () => {
  const clock = fakeClock();
  const ok = { status: 200, body: { data: { ok: true } } };
  const client = createGraphqlClient({
    label: "reference",
    endpoint: "https://reference.example",
    rps: 2,
    stopOnQuota: true,
    fetchImpl: fakeFetch([ok, ok, ok]),
    ...clock,
  });
  for (let index = 0; index < 3; index += 1) {
    assert.deepEqual(await client.request("query Q { ok }"), { ok: true });
  }
  assert.deepEqual(clock.sleeps, [500, 500]);
  assert.equal(client.requestCount(), 3);
});

test("createGraphqlClient retries 5xx and network errors with backoff", async () => {
  const clock = fakeClock();
  const client = createGraphqlClient({
    label: "candidate",
    endpoint: "https://candidate.example",
    rps: 1000,
    stopOnQuota: false,
    fetchImpl: fakeFetch([
      { status: 503, body: "busy" },
      new Error("socket hang up"),
      { status: 200, body: { data: { ok: 1 } } },
    ]),
    ...clock,
  });
  assert.deepEqual(await client.request("query Q { ok }"), { ok: 1 });
  assert.equal(client.requestCount(), 3);
  assert.ok(clock.sleeps.includes(1000) && clock.sleeps.includes(2000));
});

test("createGraphqlClient stops at the first quota signal when asked", async () => {
  const quota = createGraphqlClient({
    label: "reference",
    endpoint: "https://reference.example",
    rps: 1000,
    stopOnQuota: true,
    fetchImpl: fakeFetch([{ status: 429, body: "Tier Quota" }]),
    ...fakeClock(),
  });
  await assert.rejects(quota.request("query Q { ok }"), QuotaStopError);
  assert.equal(quota.requestCount(), 1);

  const quotaError = createGraphqlClient({
    label: "reference",
    endpoint: "https://reference.example",
    rps: 1000,
    stopOnQuota: true,
    fetchImpl: fakeFetch([
      {
        status: 200,
        body: { errors: [{ message: "Monthly query quota exceeded" }] },
      },
    ]),
    ...fakeClock(),
  });
  await assert.rejects(quotaError.request("query Q { ok }"), QuotaStopError);

  const retrying = createGraphqlClient({
    label: "candidate",
    endpoint: "https://candidate.example",
    rps: 1000,
    stopOnQuota: false,
    fetchImpl: fakeFetch(
      Array.from({ length: 4 }, () => ({ status: 429, body: "" })),
    ),
    ...fakeClock(),
  });
  await assert.rejects(
    retrying.request("query Q { ok }"),
    /gave up after 4 attempts/,
  );
  assert.equal(retrying.requestCount(), 4);

  const fatal = createGraphqlClient({
    label: "candidate",
    endpoint: "https://candidate.example",
    rps: 1000,
    stopOnQuota: false,
    fetchImpl: fakeFetch([
      { status: 200, body: { errors: [{ message: "field not found" }] } },
    ]),
    ...fakeClock(),
  });
  await assert.rejects(
    fatal.request("query Q { ok }"),
    /GraphQL error: field not found/,
  );
  assert.equal(fatal.requestCount(), 1);
});

test("runDataCheck passes identical endpoints with few reference requests", async () => {
  const { candidate, reference } = endpoints();
  const summary = await runDataCheck({
    args: ARGS,
    candidate,
    reference,
    random: () => 0.5,
  });
  assert.equal(summary.ok, true, renderText(summary));
  const swap = summary.entities.find((entity) => entity.name === "Swap");
  assert.equal(swap.counts.mode, "anchored");
  assert.deepEqual(
    swap.counts.perChain.map((chain) => [
      chain.chainId,
      chain.candidate,
      chain.reference,
    ]),
    [
      [143, 12, 12],
      [42220, 40, 40],
    ],
  );
  assert.equal(swap.sample.mismatches.length, 0);
  // Schema, meta, one changed-row page and two probes per anchored chain, two
  // probes per total entity, and one row fetch per entity.
  assert.equal(summary.requests.reference, 2 + 6 + 2 + 2);
  assert.match(renderText(summary), /Result: PASS/);
});

test("runDataCheck fails on a missing reference row", async () => {
  const referenceTables = tablesFixture();
  referenceTables.Swap = referenceTables.Swap.filter(
    (row) => row.id !== "42220_0003",
  );
  const { candidate, reference } = endpoints({ referenceTables });
  const summary = await runDataCheck({
    args: ARGS,
    candidate,
    reference,
    random: () => 0,
  });
  assert.equal(summary.ok, false);
  const swap = summary.entities.find((entity) => entity.name === "Swap");
  assert.deepEqual(
    swap.counts.perChain.find((chain) => chain.chainId === 42220),
    { chainId: 42220, candidate: 40, reference: 39, match: false },
  );
  assert.deepEqual(swap.sample.mismatches, [
    { id: "42220_0003", reason: "missing on reference" },
  ]);
  assert.match(renderText(summary), /Swap count: chain 42220: 40 vs 39/);
});

test("runDataCheck skips rows that changed after the anchor", async () => {
  const referenceTables = tablesFixture();
  referenceTables.Pool[0] = {
    ...referenceTables.Pool[0],
    updatedAtBlock: "510",
    reserves: { a: 9 },
  };
  const { candidate, reference } = endpoints({ referenceTables });
  const summary = await runDataCheck({ args: ARGS, candidate, reference });
  assert.equal(summary.ok, true, renderText(summary));
  const pool = summary.entities.find((entity) => entity.name === "Pool");
  assert.equal(pool.sample.skippedAfterAnchor, 1);
});

test("runDataCheck sets aside rows one side changed after the anchor", async () => {
  // A mutable row the reference rewrote at block 510, past chain 42220's
  // anchor of 500: the raw anchored counts differ, but the data agrees.
  const referenceTables = tablesFixture();
  referenceTables.Swap[5] = { ...referenceTables.Swap[5], blockNumber: "510" };
  const { candidate, reference } = endpoints({ referenceTables });
  const summary = await runDataCheck({ args: ARGS, candidate, reference });
  assert.equal(summary.ok, true, renderText(summary));
  const swap = summary.entities.find((entity) => entity.name === "Swap");
  assert.deepEqual(
    swap.counts.perChain.find((chain) => chain.chainId === 42220),
    {
      chainId: 42220,
      candidate: 39,
      reference: 39,
      match: true,
      setAside: { candidate: 1, reference: 0 },
    },
  );
});

test("runDataCheck still finds a missing row that a changed row hides", async () => {
  // The candidate lacks one row and the reference moved another past the
  // anchor, so the raw counts tie at 39. Setting the moved row aside exposes
  // the gap.
  const candidateTables = tablesFixture();
  candidateTables.Swap = candidateTables.Swap.filter(
    (row) => row.id !== "42220_0003",
  );
  const referenceTables = tablesFixture();
  referenceTables.Swap[5] = { ...referenceTables.Swap[5], blockNumber: "510" };
  const { candidate, reference } = endpoints({
    candidateTables,
    referenceTables,
  });
  const summary = await runDataCheck({
    args: ARGS,
    candidate,
    reference,
    random: () => 0,
  });
  assert.equal(summary.ok, false);
  const swap = summary.entities.find((entity) => entity.name === "Swap");
  const chain = swap.counts.perChain.find((row) => row.chainId === 42220);
  assert.deepEqual(
    [chain.candidate, chain.reference, chain.match],
    [38, 39, false],
  );
});

test("listTouchedIds gives up past its cap", async () => {
  const entity = { name: "Swap", whereType: "Swap_bool_exp" };
  const client = {
    async request(_query, variables) {
      const rows = ["a", "b", "c"].map((id) => ({ id }));
      return {
        rows: rows.slice(variables.offset, variables.offset + variables.limit),
      };
    },
  };
  assert.deepEqual(await listTouchedIds(client, entity, {}, 3), [
    "a",
    "b",
    "c",
  ]);
  assert.equal(await listTouchedIds(client, entity, {}, 2), null);
});

test("runDataCheck stops early on a schema difference or a syncing candidate", async () => {
  const schemaRun = endpoints({
    referenceSchema: buildSchema({ swapAmountType: "String" }),
  });
  const schemaSummary = await runDataCheck({ args: ARGS, ...schemaRun });
  assert.equal(schemaSummary.ok, false);
  assert.equal(schemaSummary.meta, null);
  assert.deepEqual(schemaRun.reference.calls, ["DataCheckSchema"]);

  const syncingRun = endpoints({
    candidateMeta: META.map((row) => ({ ...row, isReady: false })),
  });
  const syncingSummary = await runDataCheck({ args: ARGS, ...syncingRun });
  assert.equal(syncingSummary.ok, false);
  assert.equal(syncingSummary.entities.length, 0);
  assert.deepEqual(syncingRun.reference.calls, [
    "DataCheckSchema",
    "DataCheckMeta",
  ]);
});

test("runDataCheck stops at once when the reference reports its quota", async () => {
  const run = endpoints({ quotaAfter: 3 });
  const summary = await runDataCheck({ args: ARGS, ...run });
  assert.equal(summary.ok, false);
  assert.match(summary.stopped, /quota/);
  assert.equal(run.reference.requestCount(), 4);
  assert.match(renderText(summary), /Stopped: .*quota/);
});
