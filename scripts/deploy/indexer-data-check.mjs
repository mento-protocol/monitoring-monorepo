#!/usr/bin/env node

// Compares a candidate indexer endpoint (the self-hosted indexer) with the
// reference endpoint (the hosted indexer) before a cutover.
//
// Neither endpoint exposes aggregate fields, so the check counts rows by
// probing offsets. The reference is the hosted plan, whose shared query quota
// also serves production: the check verifies reference counts with two probes
// per entity and stops at the first HTTP 429 or quota error.
//
//   node scripts/deploy/indexer-data-check.mjs \
//     --candidate https://indexer.mento.org/v1/graphql \
//     --reference https://indexer.hyperindex.xyz/2f3dd15/v1/graphql

import { pathToFileURL } from "node:url";

export const DEFAULT_SAMPLE = 100;
export const DEFAULT_RPS = 4;
export const SAMPLE_PAGE_SIZE = 25;
export const ROW_CAP = 1000;
// Past this many IDs changed after the anchor, counts compare without
// setting those rows aside. At the chain tip each side holds a handful.
export const MAX_TOUCHED_IDS = 10 * ROW_CAP;
export const EXCLUDED_ENTITIES = new Set(["chain_metadata"]);
const GRAPHQL_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1_000;
const MAX_PROBE_OFFSET = 2 ** 40;
const QUOTA_MESSAGE = /quota|rate.?limit|too many requests/i;
const BLOCK_FIELD = /block(?:number)?$/i;

export const INTROSPECTION_QUERY = `query DataCheckSchema {
  __schema {
    queryType { name }
    types {
      kind
      name
      fields(includeDeprecated: true) {
        name
        args { name type { ...TypeRef } }
        type { ...TypeRef }
      }
      inputFields { name type { ...TypeRef } }
      enumValues(includeDeprecated: true) { name }
    }
  }
}
fragment TypeRef on __Type {
  kind
  name
  ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } }
}`;

export const META_QUERY = `query DataCheckMeta {
  _meta { chainId startBlock progressBlock isReady readyAt eventsProcessed }
}`;

// ── Arguments ────────────────────────────────────────────────────────────────

function parsePositiveNumber(flag, value, { integer = false, max } = {}) {
  const number = Number(value);
  const valid =
    Number.isFinite(number) &&
    number > 0 &&
    (!integer || Number.isInteger(number)) &&
    (max === undefined || number <= max);
  if (!valid) {
    const kind = integer ? "a positive integer" : "a positive number";
    const limit = max === undefined ? "" : ` up to ${max}`;
    throw new Error(`${flag} must be ${kind}${limit}, got "${value}"`);
  }
  return number;
}

function requireHttpUrl(flag, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${flag} must be a URL, got "${value}"`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${flag} must be an http or https URL, got "${value}"`);
  }
  return value;
}

export function parseArgs(argv) {
  const args = {
    candidate: "",
    reference: "",
    sample: DEFAULT_SAMPLE,
    rps: DEFAULT_RPS,
    entities: [],
    allowSyncing: false,
    json: false,
    help: false,
  };
  let index = 0;
  const nextValue = (flag, inline) => {
    if (inline !== undefined) return inline;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} needs a value`);
    }
    index += 1;
    return value;
  };

  for (; index < argv.length; index += 1) {
    const raw = argv[index];
    const equals = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = equals === -1 ? raw : raw.slice(0, equals);
    const inline = equals === -1 ? undefined : raw.slice(equals + 1);
    switch (flag) {
      case "--candidate":
        args.candidate = nextValue(flag, inline);
        break;
      case "--reference":
        args.reference = nextValue(flag, inline);
        break;
      case "--sample":
        args.sample = parsePositiveNumber(flag, nextValue(flag, inline), {
          integer: true,
          max: ROW_CAP,
        });
        break;
      case "--rps":
        args.rps = parsePositiveNumber(flag, nextValue(flag, inline));
        break;
      case "--entities":
        args.entities = nextValue(flag, inline)
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean);
        break;
      case "--allow-syncing":
        args.allowSyncing = true;
        break;
      case "--json":
      case "-j":
        args.json = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new Error(`Unexpected argument: ${raw}`);
    }
  }

  if (!args.help) {
    if (!args.candidate) throw new Error("--candidate is required");
    if (!args.reference) throw new Error("--reference is required");
    requireHttpUrl("--candidate", args.candidate);
    requireHttpUrl("--reference", args.reference);
  }
  return args;
}

// ── GraphQL client ───────────────────────────────────────────────────────────

export class QuotaStopError extends Error {
  constructor(message) {
    super(message);
    this.name = "QuotaStopError";
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function truncate(text, length = 300) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length)}…` : flat;
}

async function sendOnce(fetchImpl, endpoint, query, variables) {
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        variables === undefined ? { query } : { query, variables },
      ),
      signal: AbortSignal.timeout(GRAPHQL_TIMEOUT_MS),
    });
  } catch (error) {
    return { kind: "retry", detail: `request failed: ${error.message}` };
  }
  const text = await response.text();
  if (response.status === 429) {
    return { kind: "quota", detail: `HTTP 429 ${truncate(text)}` };
  }
  if (response.status >= 500) {
    return {
      kind: "retry",
      detail: `HTTP ${response.status} ${truncate(text)}`,
    };
  }
  if (!response.ok) {
    return {
      kind: "fatal",
      detail: `HTTP ${response.status} ${truncate(text)}`,
    };
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "fatal", detail: `non-JSON response: ${truncate(text)}` };
  }
  if (Array.isArray(body.errors) && body.errors.length > 0) {
    const detail = body.errors.map((error) => error.message).join("; ");
    if (QUOTA_MESSAGE.test(detail)) return { kind: "quota", detail };
    return { kind: "fatal", detail: `GraphQL error: ${truncate(detail)}` };
  }
  return { kind: "data", data: body.data };
}

// Rate-limits each endpoint to `rps`, retries network errors and 5xx with
// exponential backoff, and throws QuotaStopError at the first quota signal
// when `stopOnQuota` is set.
export function createGraphqlClient({
  label,
  endpoint,
  rps,
  stopOnQuota,
  fetchImpl = fetch,
  sleep = defaultSleep,
  now = () => Date.now(),
}) {
  const intervalMs = 1000 / rps;
  let nextSlot = 0;
  let requests = 0;

  async function waitForSlot() {
    const current = now();
    const slot = Math.max(current, nextSlot);
    nextSlot = slot + intervalMs;
    if (slot > current) await sleep(slot - current);
  }

  async function request(query, variables) {
    for (let attempt = 0; ; attempt += 1) {
      await waitForSlot();
      requests += 1;
      const outcome = await sendOnce(fetchImpl, endpoint, query, variables);
      if (outcome.kind === "data") return outcome.data;
      if (outcome.kind === "quota" && stopOnQuota) {
        throw new QuotaStopError(
          `${label} reported a rate limit or quota (${outcome.detail}). Stopped at once: the hosted plan's shared quota also serves production.`,
        );
      }
      if (outcome.kind === "fatal") {
        throw new Error(`${label}: ${outcome.detail}`);
      }
      if (attempt >= MAX_RETRIES) {
        throw new Error(
          `${label}: ${outcome.detail} (gave up after ${attempt + 1} attempts)`,
        );
      }
      await sleep(RETRY_BASE_MS * 2 ** attempt);
    }
  }

  return { label, endpoint, request, requestCount: () => requests };
}

// ── Schema ───────────────────────────────────────────────────────────────────

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export function unwrapType(type) {
  let current = type;
  let list = false;
  while (current && (current.kind === "NON_NULL" || current.kind === "LIST")) {
    if (current.kind === "LIST") list = true;
    current = current.ofType;
  }
  return { kind: current?.kind ?? null, name: current?.name ?? null, list };
}

function fieldSignature(field) {
  const args = (field.args ?? [])
    .map((arg) => ({ name: arg.name, type: arg.type }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return canonicalJson({ type: field.type, args });
}

function normalizeSchema(schema) {
  const types = new Map();
  for (const type of schema.types ?? []) {
    if (type.name.startsWith("__")) continue;
    types.set(type.name, {
      kind: type.kind,
      fields: new Map(
        (type.fields ?? []).map((field) => [field.name, fieldSignature(field)]),
      ),
      inputFields: new Map(
        (type.inputFields ?? []).map((field) => [
          field.name,
          canonicalJson(field.type),
        ]),
      ),
      enumValues: (type.enumValues ?? []).map((value) => value.name).sort(),
    });
  }
  return { queryType: schema.queryType?.name ?? null, types };
}

// Compares two maps by key. With `compareValues`, values are canonical
// strings and must also match.
function diffMembers(
  differences,
  label,
  candidate,
  reference,
  compareValues = true,
) {
  const names = [...new Set([...candidate.keys(), ...reference.keys()])].sort();
  for (const name of names) {
    if (!reference.has(name)) {
      differences.push(`${label} ${name}: only on candidate`);
    } else if (!candidate.has(name)) {
      differences.push(`${label} ${name}: only on reference`);
    } else if (compareValues && candidate.get(name) !== reference.get(name)) {
      differences.push(`${label} ${name}: type or arguments differ`);
    }
  }
}

export function diffSchemas(candidateSchema, referenceSchema) {
  const candidate = normalizeSchema(candidateSchema);
  const reference = normalizeSchema(referenceSchema);
  const differences = [];
  if (candidate.queryType !== reference.queryType) {
    differences.push(
      `query type: ${candidate.queryType} on candidate, ${reference.queryType} on reference`,
    );
  }
  diffMembers(differences, "type", candidate.types, reference.types, false);
  for (const [name, type] of candidate.types) {
    const other = reference.types.get(name);
    if (!other) continue;
    if (type.kind !== other.kind) {
      differences.push(`type ${name}: kind ${type.kind} vs ${other.kind}`);
    }
    diffMembers(differences, `${name} field`, type.fields, other.fields);
    diffMembers(
      differences,
      `${name} input field`,
      type.inputFields,
      other.inputFields,
    );
    if (type.enumValues.join("\n") !== other.enumValues.join("\n")) {
      differences.push(`${name}: enum values differ`);
    }
  }
  return differences;
}

// Scalar and enum fields an entity row can select without arguments.
export function selectableFields(objectType) {
  return (objectType.fields ?? [])
    .filter((field) => {
      const target = unwrapType(field.type);
      const scalar = target.kind === "SCALAR" || target.kind === "ENUM";
      const needsArgs = (field.args ?? []).some(
        (arg) => arg.type?.kind === "NON_NULL",
      );
      return scalar && !needsArgs;
    })
    .map((field) => field.name);
}

// Tables are the query_root fields that have a matching `<name>_by_pk`.
export function listEntities(schema, only = []) {
  const types = new Map((schema.types ?? []).map((type) => [type.name, type]));
  const queryRoot = types.get(schema.queryType?.name ?? "query_root");
  const rootFields = new Map(
    (queryRoot?.fields ?? []).map((field) => [field.name, field]),
  );
  const entities = [];
  for (const field of rootFields.values()) {
    if (field.name.startsWith("_") || EXCLUDED_ENTITIES.has(field.name)) {
      continue;
    }
    if (!rootFields.has(`${field.name}_by_pk`)) continue;
    const objectType = types.get(unwrapType(field.type).name);
    if (objectType?.kind !== "OBJECT") continue;
    const fields = selectableFields(objectType);
    if (!fields.includes("id")) continue;
    const whereArg = (field.args ?? []).find((arg) => arg.name === "where");
    entities.push({
      name: field.name,
      whereType: whereArg ? unwrapType(whereArg.type).name : null,
      fields,
      anchored: fields.includes("chainId") && fields.includes("blockNumber"),
    });
  }
  entities.sort((left, right) => left.name.localeCompare(right.name));
  if (only.length === 0) return entities;

  const known = new Set(entities.map((entity) => entity.name));
  const unknown = only.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(`Unknown entities: ${unknown.join(", ")}`);
  }
  return entities.filter((entity) => only.includes(entity.name));
}

// ── Chain progress ───────────────────────────────────────────────────────────

export function summarizeMeta(candidateRows, referenceRows, { allowSyncing }) {
  const byChain = (rows) =>
    new Map((rows ?? []).map((row) => [Number(row.chainId), row]));
  const candidate = byChain(candidateRows);
  const reference = byChain(referenceRows);
  const chainIds = [
    ...new Set([...candidate.keys(), ...reference.keys()]),
  ].sort((left, right) => left - right);
  const errors = [];
  const chains = [];
  const anchors = {};

  for (const chainId of chainIds) {
    const own = candidate.get(chainId);
    const other = reference.get(chainId);
    if (!own || !other) {
      errors.push(
        `chain ${chainId}: missing from the ${own ? "reference" : "candidate"} _meta`,
      );
      continue;
    }
    if (String(own.startBlock) !== String(other.startBlock)) {
      errors.push(
        `chain ${chainId}: start block ${own.startBlock} on candidate, ${other.startBlock} on reference`,
      );
    }
    if (!own.isReady && !allowSyncing) {
      errors.push(
        `chain ${chainId}: candidate is still syncing (progress block ${own.progressBlock})`,
      );
    }
    const anchor = Math.min(
      Number(own.progressBlock),
      Number(other.progressBlock),
    );
    anchors[chainId] = anchor;
    chains.push({
      chainId,
      startBlock: own.startBlock,
      progressBlock: {
        candidate: own.progressBlock,
        reference: other.progressBlock,
      },
      isReady: { candidate: own.isReady, reference: other.isReady },
      eventsProcessed: {
        candidate: own.eventsProcessed,
        reference: other.eventsProcessed,
      },
      anchor,
    });
  }
  return { ok: errors.length === 0, errors, chains, anchors };
}

// ── Counting without aggregates ──────────────────────────────────────────────

// `probe(offset)` resolves true when a row exists at that offset. Exponential
// then binary search: about 2 * log2(n) probes.
export async function countRows(probe) {
  if (!(await probe(0))) return 0;
  let present = 0;
  let missing = 1;
  while (await probe(missing)) {
    present = missing;
    missing *= 2;
    if (missing > MAX_PROBE_OFFSET) {
      throw new Error(
        `row count exceeds ${MAX_PROBE_OFFSET}; probe looks unbounded`,
      );
    }
  }
  while (missing - present > 1) {
    const middle = Math.floor((present + missing) / 2);
    if (await probe(middle)) present = middle;
    else missing = middle;
  }
  return present + 1;
}

// Two probes confirm a known count: a row at n - 1 and none at n.
export async function verifyCount(probe, expected) {
  if (expected === 0) return !(await probe(0));
  if (!(await probe(expected - 1))) return false;
  return !(await probe(expected));
}

export function anchoredWhere(chainId, anchor) {
  return { chainId: { _eq: chainId }, blockNumber: { _lte: anchor } };
}

export function touchedWhere(chainId, anchor) {
  return { chainId: { _eq: chainId }, blockNumber: { _gt: anchor } };
}

// IDs of the rows a side last wrote after the anchor, or null past `cap`.
export async function listTouchedIds(
  client,
  entity,
  where,
  cap = MAX_TOUCHED_IDS,
) {
  const query = `query DataCheckTouched($where: ${entity.whereType}, $offset: Int!, $limit: Int!) {
  rows: ${entity.name}(order_by: {id: asc}, limit: $limit, offset: $offset, where: $where) { id }
}`;
  const ids = [];
  for (let offset = 0; ; offset += ROW_CAP) {
    const data = await client.request(query, {
      where,
      offset,
      limit: ROW_CAP,
    });
    const rows = data?.rows ?? [];
    ids.push(...rows.map((row) => row.id));
    if (ids.length > cap) return null;
    if (rows.length < ROW_CAP) return ids;
  }
}

// How many of `ids` a side holds inside `where`.
async function countHeld(client, entity, where, ids) {
  const query = `query DataCheckHeld($where: ${entity.whereType}, $limit: Int!) {
  rows: ${entity.name}(limit: $limit, where: $where) { id }
}`;
  let held = 0;
  for (let start = 0; start < ids.length; start += ROW_CAP) {
    const data = await client.request(query, {
      where: { ...where, id: { _in: ids.slice(start, start + ROW_CAP) } },
      limit: ROW_CAP,
    });
    held += (data?.rows ?? []).length;
  }
  return held;
}

function variableDeclarations(entity, where, extra) {
  const declarations = [...extra];
  if (where) declarations.push(`$where: ${entity.whereType}`);
  return declarations.length > 0 ? `(${declarations.join(", ")})` : "";
}

export function offsetProbe(client, entity, where) {
  const variables = variableDeclarations(entity, where, ["$offset: Int!"]);
  const whereArg = where ? ", where: $where" : "";
  const query = `query DataCheckProbe${variables} {
  rows: ${entity.name}(order_by: {id: asc}, limit: 1, offset: $offset${whereArg}) { id }
}`;
  return async (offset) => {
    const data = await client.request(
      query,
      where ? { offset, where } : { offset },
    );
    return Array.isArray(data?.rows) && data.rows.length > 0;
  };
}

async function compareCounts(candidate, reference, entity, where) {
  const candidateCount = await countRows(offsetProbe(candidate, entity, where));
  const referenceProbe = offsetProbe(reference, entity, where);
  if (await verifyCount(referenceProbe, candidateCount)) {
    return {
      candidate: candidateCount,
      reference: candidateCount,
      match: true,
    };
  }
  const referenceCount = await countRows(referenceProbe);
  return {
    candidate: candidateCount,
    reference: referenceCount,
    match: candidateCount === referenceCount,
  };
}

// Mutable entities rewrite blockNumber when a row changes. A row one side
// changed after the anchor drops out of that side's anchored count while the
// other side still counts it, so such rows are set aside on both sides.
async function compareAnchoredCounts(
  candidate,
  reference,
  entity,
  chainId,
  anchor,
) {
  const where = anchoredWhere(chainId, anchor);
  const after = touchedWhere(chainId, anchor);
  const candidateTouched = await listTouchedIds(candidate, entity, after);
  const referenceTouched = await listTouchedIds(reference, entity, after);
  const counts = await compareCounts(candidate, reference, entity, where);
  if (candidateTouched === null || referenceTouched === null) {
    return { chainId, ...counts, touchedOverCap: true };
  }
  const candidateSetAside = await countHeld(
    candidate,
    entity,
    where,
    referenceTouched,
  );
  const referenceSetAside = await countHeld(
    reference,
    entity,
    where,
    candidateTouched,
  );
  if (candidateSetAside === 0 && referenceSetAside === 0) {
    return { chainId, ...counts };
  }
  const candidateCount = counts.candidate - candidateSetAside;
  const referenceCount = counts.reference - referenceSetAside;
  return {
    chainId,
    candidate: candidateCount,
    reference: referenceCount,
    match: candidateCount === referenceCount,
    setAside: { candidate: candidateSetAside, reference: referenceSetAside },
  };
}

// ── Row samples ──────────────────────────────────────────────────────────────

export function chooseSamplePages(total, sample, random = Math.random) {
  if (total <= 0) return [];
  if (total <= sample) return [{ offset: 0, limit: total }];
  const limit = Math.min(SAMPLE_PAGE_SIZE, sample);
  const pages = Math.ceil(sample / limit);
  const maxOffset = total - limit;
  return Array.from({ length: pages }, () => ({
    offset: Math.floor(random() * (maxOffset + 1)),
    limit,
  }));
}

function numericTextEquals(text, number) {
  return (
    /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(text.trim()) && Number(text) === number
  );
}

export function valuesEqual(left, right) {
  const a = left ?? null;
  const b = right ?? null;
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a === "number" && typeof b === "string")
    return numericTextEquals(b, a);
  if (typeof a === "string" && typeof b === "number")
    return numericTextEquals(a, b);
  if (typeof a === "object" && typeof b === "object") {
    return canonicalJson(a) === canonicalJson(b);
  }
  return false;
}

function toBigInt(value) {
  if (typeof value === "number" && Number.isInteger(value))
    return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return null;
}

// A row changed or appeared after the anchor when any block field exceeds the
// anchor of its chain. Rows without a chainId use the highest anchor.
export function isAfterAnchor(row, anchors) {
  const values = Object.values(anchors);
  if (values.length === 0) return false;
  const chainAnchor = anchors[Number(row.chainId)];
  const anchor = BigInt(chainAnchor ?? Math.max(...values));
  return Object.entries(row).some(([field, value]) => {
    if (!BLOCK_FIELD.test(field)) return false;
    const block = toBigInt(value);
    return block !== null && block > anchor;
  });
}

export function compareSample(candidateRows, referenceRows, anchors) {
  const referenceById = new Map(referenceRows.map((row) => [row.id, row]));
  const mismatches = [];
  let matched = 0;
  let skippedAfterAnchor = 0;
  for (const row of candidateRows) {
    const other = referenceById.get(row.id);
    const differing = other
      ? Object.keys(row).filter(
          (field) => !valuesEqual(row[field], other[field]),
        )
      : null;
    if (differing && differing.length === 0) {
      matched += 1;
    } else if (
      isAfterAnchor(row, anchors) ||
      (other && isAfterAnchor(other, anchors))
    ) {
      skippedAfterAnchor += 1;
    } else if (!other) {
      mismatches.push({ id: row.id, reason: "missing on reference" });
    } else {
      mismatches.push({
        id: row.id,
        reason: "fields differ",
        fields: differing.map((field) => ({
          field,
          candidate: row[field],
          reference: other[field],
        })),
      });
    }
  }
  return {
    checked: candidateRows.length,
    matched,
    skippedAfterAnchor,
    mismatches,
  };
}

async function sampleEntity({
  candidate,
  reference,
  entity,
  where,
  total,
  args,
  anchors,
  random,
}) {
  const selection = entity.fields.join(" ");
  const pageVariables = variableDeclarations(entity, where, [
    "$offset: Int!",
    "$limit: Int!",
  ]);
  const whereArg = where ? ", where: $where" : "";
  const pageQuery = `query DataCheckSample${pageVariables} {
  rows: ${entity.name}(order_by: {id: asc}, offset: $offset, limit: $limit${whereArg}) { ${selection} }
}`;
  const byId = new Map();
  for (const page of chooseSamplePages(total, args.sample, random)) {
    const data = await candidate.request(
      pageQuery,
      where ? { ...page, where } : page,
    );
    for (const row of data?.rows ?? []) byId.set(row.id, row);
  }
  const candidateRows = [...byId.values()];
  if (candidateRows.length === 0) {
    return { checked: 0, matched: 0, skippedAfterAnchor: 0, mismatches: [] };
  }

  const rowsQuery = `query DataCheckRows($where: ${entity.whereType}) {
  rows: ${entity.name}(where: $where, limit: ${ROW_CAP}) { ${selection} }
}`;
  const data = await reference.request(rowsQuery, {
    where: { id: { _in: candidateRows.map((row) => row.id) } },
  });
  return compareSample(candidateRows, data?.rows ?? [], anchors);
}

// ── Entity check ─────────────────────────────────────────────────────────────

async function checkEntity(entity, context) {
  const { candidate, reference, anchors } = context;
  if (!entity.whereType) {
    return {
      name: entity.name,
      ok: false,
      error: "the root field has no where argument",
    };
  }

  let counts;
  let sampleWhere = null;
  if (entity.anchored) {
    const perChain = [];
    for (const [chainId, anchor] of Object.entries(anchors)) {
      perChain.push(
        await compareAnchoredCounts(
          candidate,
          reference,
          entity,
          Number(chainId),
          anchor,
        ),
      );
    }
    counts = {
      mode: "anchored",
      perChain,
      candidate: perChain.reduce((sum, chain) => sum + chain.candidate, 0),
      reference: perChain.reduce((sum, chain) => sum + chain.reference, 0),
      match: perChain.every((chain) => chain.match),
    };
    sampleWhere = {
      _or: Object.entries(anchors).map(([chainId, anchor]) =>
        anchoredWhere(Number(chainId), anchor),
      ),
    };
  } else {
    counts = {
      mode: "total",
      ...(await compareCounts(candidate, reference, entity, null)),
    };
  }

  const sample = await sampleEntity({
    ...context,
    entity,
    where: sampleWhere,
    total: counts.candidate,
  });
  return {
    name: entity.name,
    ok: counts.match && sample.mismatches.length === 0,
    counts,
    sample,
  };
}

function finish(summary, candidate, reference) {
  const entities = summary.entities;
  summary.totals = {
    entities: entities.length,
    countMismatches: entities.filter(
      (entity) => entity.counts && !entity.counts.match,
    ).length,
    sampleMismatches: entities.reduce(
      (sum, entity) => sum + (entity.sample?.mismatches.length ?? 0),
      0,
    ),
    rowsSampled: entities.reduce(
      (sum, entity) => sum + (entity.sample?.checked ?? 0),
      0,
    ),
    entityErrors: entities.filter((entity) => entity.error).length,
  };
  summary.requests = {
    candidate: candidate.requestCount(),
    reference: reference.requestCount(),
  };
  summary.ok =
    summary.stopped === null &&
    summary.schema?.identical === true &&
    summary.meta?.ok === true &&
    entities.length > 0 &&
    entities.every((entity) => entity.ok);
  return summary;
}

export async function runDataCheck({
  args,
  candidate,
  reference,
  random = Math.random,
  log = () => {},
}) {
  const summary = {
    ok: false,
    candidate: candidate.endpoint,
    reference: reference.endpoint,
    schema: null,
    meta: null,
    entities: [],
    totals: null,
    requests: null,
    stopped: null,
  };
  try {
    log("Comparing schemas");
    const candidateSchema = (await candidate.request(INTROSPECTION_QUERY))
      .__schema;
    const referenceSchema = (await reference.request(INTROSPECTION_QUERY))
      .__schema;
    const differences = diffSchemas(candidateSchema, referenceSchema);
    summary.schema = {
      identical: differences.length === 0,
      types: (candidateSchema.types ?? []).filter(
        (type) => !type.name.startsWith("__"),
      ).length,
      differenceCount: differences.length,
      differences: differences.slice(0, 50),
    };
    if (differences.length > 0) return finish(summary, candidate, reference);

    log("Comparing chain progress");
    summary.meta = summarizeMeta(
      (await candidate.request(META_QUERY))._meta,
      (await reference.request(META_QUERY))._meta,
      { allowSyncing: args.allowSyncing },
    );
    if (!summary.meta.ok) return finish(summary, candidate, reference);

    const entities = listEntities(candidateSchema, args.entities);
    for (const [index, entity] of entities.entries()) {
      log(`[${index + 1}/${entities.length}] ${entity.name}`);
      summary.entities.push(
        await checkEntity(entity, {
          candidate,
          reference,
          anchors: summary.meta.anchors,
          args,
          random,
        }),
      );
    }
  } catch (error) {
    if (!(error instanceof QuotaStopError)) throw error;
    summary.stopped = error.message;
  }
  return finish(summary, candidate, reference);
}

// ── Output ───────────────────────────────────────────────────────────────────

function pad(value, width) {
  return String(value).padEnd(width);
}

function renderChains(meta) {
  const lines = [
    "Chains (anchor = lower progress block of the two endpoints):",
    `  ${pad("chain", 7)}${pad("start", 11)}${pad("candidate", 12)}${pad("reference", 12)}${pad("anchor", 12)}ready`,
  ];
  for (const chain of meta.chains) {
    lines.push(
      `  ${pad(chain.chainId, 7)}${pad(chain.startBlock, 11)}${pad(chain.progressBlock.candidate, 12)}${pad(chain.progressBlock.reference, 12)}${pad(chain.anchor, 12)}${chain.isReady.candidate ? "yes" : "no"}`,
    );
  }
  for (const error of meta.errors) lines.push(`  ✗ ${error}`);
  return lines;
}

function renderEntities(entities) {
  const lines = [
    "Entities (anchored: chainId and blockNumber <= anchor; total: whole table, can drift at the tip):",
    `  ${pad("entity", 40)}${pad("mode", 10)}${pad("candidate", 11)}${pad("reference", 11)}${pad("sample", 10)}result`,
  ];
  for (const entity of entities) {
    if (entity.error) {
      lines.push(`  ${pad(entity.name, 40)}✗ ${entity.error}`);
      continue;
    }
    const sample = `${entity.sample.matched}/${entity.sample.checked}`;
    lines.push(
      `  ${pad(entity.name, 40)}${pad(entity.counts.mode, 10)}${pad(entity.counts.candidate, 11)}${pad(entity.counts.reference, 11)}${pad(sample, 10)}${entity.ok ? "ok" : "MISMATCH"}`,
    );
  }
  return lines;
}

function renderMismatches(entities) {
  const lines = [];
  for (const entity of entities) {
    if (entity.counts && !entity.counts.match) {
      const detail =
        entity.counts.mode === "anchored"
          ? entity.counts.perChain
              .filter((chain) => !chain.match)
              .map(
                (chain) =>
                  `chain ${chain.chainId}: ${chain.candidate} vs ${chain.reference}${
                    chain.touchedOverCap
                      ? `; over ${MAX_TOUCHED_IDS} rows changed after the anchor, so none were set aside`
                      : ""
                  }`,
              )
              .join(", ")
          : `${entity.counts.candidate} vs ${entity.counts.reference}; possibly tip drift, rerun with --entities ${entity.name}`;
      lines.push(`  ${entity.name} count: ${detail}`);
    }
    for (const mismatch of entity.sample?.mismatches ?? []) {
      const fields = mismatch.fields
        ? `: ${mismatch.fields.map((field) => field.field).join(", ")}`
        : "";
      lines.push(`  ${entity.name} ${mismatch.id} ${mismatch.reason}${fields}`);
    }
  }
  return lines.length > 0 ? ["Mismatches:", ...lines] : [];
}

export function renderText(summary) {
  const lines = [
    "Indexer data check",
    `  candidate  ${summary.candidate}`,
    `  reference  ${summary.reference}`,
    "",
  ];
  if (summary.schema) {
    lines.push(
      summary.schema.identical
        ? `Schema: identical (${summary.schema.types} types)`
        : `Schema: ${summary.schema.differenceCount} differences`,
      ...summary.schema.differences.map((difference) => `  ✗ ${difference}`),
      "",
    );
  }
  if (summary.meta) lines.push(...renderChains(summary.meta), "");
  if (summary.entities.length > 0) {
    lines.push(...renderEntities(summary.entities), "");
    const mismatches = renderMismatches(summary.entities);
    if (mismatches.length > 0) lines.push(...mismatches, "");
  }
  if (summary.stopped) lines.push(`Stopped: ${summary.stopped}`, "");
  lines.push(
    `Rows sampled: ${summary.totals.rowsSampled}; count mismatches: ${summary.totals.countMismatches}; sample mismatches: ${summary.totals.sampleMismatches}`,
    `Requests: candidate ${summary.requests.candidate}, reference ${summary.requests.reference}`,
    `Result: ${summary.ok ? "PASS" : "FAIL"}`,
  );
  return lines.join("\n");
}

function printUsage() {
  console.log(`Usage: node scripts/deploy/indexer-data-check.mjs --candidate <graphql url> --reference <graphql url> [options]

Compares a candidate indexer endpoint with the reference before a cutover:
identical GraphQL schemas, matching _meta start blocks, row counts per entity
(anchored at each chain's common progress block where the entity has chainId
and blockNumber), and a sample of rows compared field by field.

Options:
  --candidate <url>   Endpoint under test (the self-hosted indexer).
  --reference <url>   Endpoint to compare against (the hosted indexer). Stops
                      at its first HTTP 429 or quota error.
  --sample <n>        Rows sampled per entity (default ${DEFAULT_SAMPLE}, max ${ROW_CAP}).
  --rps <n>           Requests per second per endpoint (default ${DEFAULT_RPS}).
  --entities <a,b>    Check only these entities.
  --allow-syncing     Do not stop when the candidate is still syncing.
  --json, -j          Print the machine-readable summary.
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }
  const sameEndpoint = args.candidate === args.reference;
  const candidate = createGraphqlClient({
    label: "candidate",
    endpoint: args.candidate,
    rps: args.rps,
    stopOnQuota: sameEndpoint,
  });
  const reference = createGraphqlClient({
    label: "reference",
    endpoint: args.reference,
    rps: args.rps,
    stopOnQuota: true,
  });
  const summary = await runDataCheck({
    args,
    candidate,
    reference,
    log: (line) => console.error(line),
  });
  console.log(
    args.json ? JSON.stringify(summary, null, 2) : renderText(summary),
  );
  if (!summary.ok) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(`indexer data check failed: ${error.message}`);
    process.exitCode = 1;
  });
}
