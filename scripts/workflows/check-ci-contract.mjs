#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// prettier-ignore
import { contextOwnershipBlockers, envMutationBlockers, parseActionList, pinValidationOrderBlockers, sentinelBlockers, triggerBlockers } from "./ci-sentinel-core.mjs";
import { isMapping } from "../lib/workflow-yaml.mjs";
import * as yaml from "js-yaml";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Frozen: every runs-on label in .github/workflows/*.yml must be one of
// these two free, unlimited GitHub-hosted labels (issue #2400).
export const ALLOWED_RUNNER_LABELS = Object.freeze([
  "ubuntu-latest",
  "ubuntu-24.04-arm",
]);
const FORCE_ALL = "needs.changes.outputs.forceAll == 'true'";
// The required check-run name and the single job allowed to publish it. Every
// workflow in .github/workflows is scanned: a sibling workflow with a job
// named `ci` would publish the same required context, and the ruleset would be
// satisfied by whichever of them reports.
export const REQUIRED_CONTEXT = "ci";
export const CONTEXT_OWNER = ".github/workflows/ci.yml#ci";
// The pin validator must run before `pnpm install` (which executes the root
// lifecycle hooks) and before any `pnpm <alias>` step, in every job that runs
// both. ADR 0072 added `docs-checks`; `production-infra-contract` is
// unconditional and trusts the pinned `tf:test` and `issue:board:test` aliases.
// prettier-ignore
const PIN_VALIDATOR_COMMAND = Object.freeze(["node", "scripts/check-agent-quality-gate-package-scripts.mjs"]);
const INSTALL_ACTION = "$/.github/actions/pnpm-install";
// prettier-ignore
const PIN_ORDER_JOBS = Object.freeze(["scripts", "docs-checks", "production-infra-contract"]);
const DORNY_PIN = "dorny/paths-filter@ceb8a2b8f2d89434be7ff52d3de7ec3738c5cc9d";
const ALLS_GREEN_PIN =
  "re-actors/alls-green@b5b5b37504aa4183270bd3d855c52a67f212be35";
// prettier-ignore
const ORDINARY_GATE_IF = "${{ !inputs.no_skip_audit }}", AUDIT_GATE_IF = "${{ inputs.no_skip_audit }}";
// prettier-ignore
const CHECKOUT_STEP = Object.freeze({ uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", if: "${{ !inputs.no_skip_audit }}", with: { "persist-credentials": false } }), TIMELINE_STEP = Object.freeze({ uses: "Kesin11/actions-timeline@d547cc51bd6e8016ac50219eeb29a9eb385a2546", if: "always() && !inputs.no_skip_audit" });
// prettier-ignore
const ORDINARY = "*.md|aegis/**|alerts/**|docs/**|governance-watchdog/**|indexer-envio/**|indexer-selfhost/**|integration-probes/**|metrics-bridge/**|terraform/**|ui-dashboard/**|.agents/**|.claude/**|.codex/**|.github/**|patches/**|scripts/**|shared-config/**|.dependency-cruiser.cjs|.gcloudignore|.gitignore|.gitmodules|.lighthouserc.cjs|.node-version|cloudbuild.yaml|eslint.config.mjs|package.json|pnpm-lock.yaml|pnpm-workspace.yaml|terraform.stacks.json".split("|");
// prettier-ignore
const CONTROL_PLANE = ".node-version|**/package.json|**/package.json5|**/package.yaml|**/pnpm-workspace.yaml|**/pnpm-lock.yaml|**/.npmrc|**/.pnpmfile.cjs|**/pnpmfile.cjs|**/patches|**/patches/**|**/node_modules|**/node_modules/**|**/tsconfig*.json|**/eslint.config.*|**/vitest*.{js,cjs,mjs,ts,cts,mts}|**/knip.json|**/react-doctor.config.json".split("|");
export const FORCE_ALL_OUTPUT =
  "${{ inputs.no_skip_audit || steps.filter.outputs.controlPlane == 'true' || steps.filter.outputs.all_count != steps.filter.outputs.routed_count || steps.filter.outputs.all_count != steps.filter.outputs.ordinary_count || (github.event_name == 'pull_request' && github.event.pull_request.changed_files >= 3000) }}";
// prettier-ignore
export const FILTER_NAMES = Object.freeze("shared|ui|indexer|bridge|integrationProbes|aegis|terraform|alerts|govWatchdog|codeHealth|rootScripts|docs|versionSkew".split("|"));
// prettier-ignore
export const CONDITIONAL_JOBS = Object.freeze("shared|ui-static|ui|indexer-test|indexer-checks|bridge|integration-probes|aegis|alerts|gov-watchdog|terraform|scripts|docs-checks".split("|"));

// prettier-ignore
export const FIXED_JOBS = Object.freeze(["changes", ...CONDITIONAL_JOBS, "production-infra-contract"]);

// prettier-ignore
const EXPECTED_CONDITIONS = Object.freeze({ shared: `${FORCE_ALL} || needs.changes.outputs.shared == 'true'`, "ui-static": `${FORCE_ALL} || needs.changes.outputs.ui == 'true'`, ui: `${FORCE_ALL} || needs.changes.outputs.ui == 'true'`, "indexer-test": `${FORCE_ALL} || needs.changes.outputs.indexer == 'true'`, "indexer-checks": `${FORCE_ALL} || needs.changes.outputs.indexer == 'true'`, bridge: `${FORCE_ALL} || needs.changes.outputs.bridge == 'true'`, "integration-probes": `${FORCE_ALL} || needs.changes.outputs.integrationProbes == 'true'`, aegis: `${FORCE_ALL} || needs.changes.outputs.aegis == 'true'`, alerts: `${FORCE_ALL} || needs.changes.outputs.alerts == 'true'`, "gov-watchdog": `${FORCE_ALL} || needs.changes.outputs.govWatchdog == 'true'`, terraform: `${FORCE_ALL} || needs.changes.outputs.terraform == 'true'`, scripts: `${FORCE_ALL} || needs.changes.outputs.rootScripts == 'true'`, "docs-checks": `${FORCE_ALL} || needs.changes.outputs.docs == 'true'` });

// prettier-ignore
const EXPECTED_TIMEOUTS = Object.freeze({ changes: 2, shared: 10, "ui-static": 10, ui: 25, "indexer-test": 20, "indexer-checks": 10, bridge: 10, "integration-probes": 10, alerts: 10, "gov-watchdog": 8, terraform: 5, aegis: 15, scripts: 10, "docs-checks": 10, "production-infra-contract": 8, ci: 2 });
// prettier-ignore
const EXPECTED_RUNNERS = Object.freeze({ changes: "ubuntu-24.04-arm", shared: "ubuntu-latest", "ui-static": "ubuntu-latest", ui: "ubuntu-latest", "indexer-test": "ubuntu-latest", "indexer-checks": "ubuntu-latest", bridge: "ubuntu-latest", "integration-probes": "ubuntu-latest", aegis: "ubuntu-latest", alerts: "ubuntu-latest", "gov-watchdog": "ubuntu-latest", terraform: "ubuntu-24.04-arm", scripts: "ubuntu-latest", "docs-checks": "ubuntu-latest", "production-infra-contract": "ubuntu-latest", ci: "ubuntu-latest" });
// prettier-ignore
const EXPECTED_JOB_ENV = Object.freeze({ "indexer-test": { ENVIO_STRICT_START_BLOCK: "true" }, "indexer-checks": { ENVIO_STRICT_START_BLOCK: "true" }, aegis: { FOUNDRY_PROFILE: "ci" } });
// prettier-ignore
const REQUIRED_COMMANDS = Object.freeze({ "ui-static": [["VERCEL_DEPLOYMENT_ID=ci pnpm exec turbo run size-limit --filter=@mento-protocol/ui-dashboard --cache=\"$TURBO_CACHE_POLICY\"", null, { TURBO_CACHE_POLICY: "${{ inputs.no_skip_audit && 'local:,remote:' || 'local:rw' }}" }]], scripts: [["node scripts/workflows/check-ci-contract.mjs", null], ["pnpm pr:ready-state:test", null], ["pnpm pr:feedback-state:test", null], ["pnpm adr:check", null, { AGENT_QUALITY_BASE: "${{ inputs.no_skip_audit && inputs.audit_base_sha || 'origin/main' }}" }], ["pnpm adr:check:test", null]], "production-infra-contract": [["pnpm ci:contract:test", "${{ !cancelled() }}"], ["pnpm code-health:deps", "${{ !cancelled() }}"], ["pnpm skew:check", "${{ !cancelled() }}"], ["pnpm skew:check:test", "${{ !cancelled() }}"], ["node scripts/repo-health/check-guardrail-prose.mjs", null], ["node scripts/repo-health/check-guardrail-prose.test.mjs", null]] });

function list(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function setErrors(label, actual, expected) {
  const missing = expected.filter((entry) => !actual.includes(entry));
  const extra = actual.filter((entry) => !expected.includes(entry));
  // prettier-ignore
  return [...missing.map((entry) => `${label} misses ${entry}`), ...extra.map((entry) => `${label} has unexpected ${entry}`)];
}

export function aggregateViolations(results) {
  const errors = [];
  const allowedSkips = new Set(CONDITIONAL_JOBS);
  for (const name of Object.keys(results)) {
    if (!FIXED_JOBS.includes(name)) errors.push(`unexpected job: ${name}`);
  }
  for (const name of FIXED_JOBS) {
    if (!(name in results)) {
      errors.push(`missing job: ${name}`);
      continue;
    }
    const value = results[name];
    const result = typeof value === "string" ? value : value?.result;
    if (result === "success") continue;
    if (result === "skipped" && allowedSkips.has(name)) continue;
    errors.push(`invalid job result: ${name}=${String(result)}`);
  }
  return errors;
}

export function concurrencyGroup({ workflow = "CI", eventName, ref, sha }) {
  return `${workflow}-${eventName === "pull_request" ? ref : sha}`;
}

export async function loadCi(root = ROOT) {
  const { load } = await import("js-yaml");
  const workflow = load(
    readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"),
  );
  // prettier-ignore
  const filterStep = workflow.jobs?.changes?.steps?.find((step) => step.id === "filter");
  return { workflow, filters: load(filterStep?.with?.filters ?? "") };
}

export async function matchedFiles(filters, name, changes) {
  const { default: picomatch } = await import("picomatch");
  const rules = filters[name];
  if (!Array.isArray(rules)) throw new Error(`filter ${name} is missing`);
  const flattened = rules.flat(Infinity);
  if (flattened.some((rule) => typeof rule !== "string")) {
    throw new Error(`filter ${name} contains a non-string rule`);
  }
  const matchers = flattened.map((rule) => picomatch(rule, { dot: true }));
  const paths = changes.flatMap((change) =>
    change.status === "renamed" && change.previousPath
      ? [change.previousPath, change.path]
      : [change.path],
  );
  // prettier-ignore
  return [...new Set(paths.filter((path) => matchers.some((match) => match(path))))];
}

export async function forceAllForChanges(filters, changes, reportedCount) {
  const [all, routed, ordinary, controlPlane] = await Promise.all([
    matchedFiles(filters, "all", changes),
    matchedFiles(filters, "routed", changes),
    matchedFiles(filters, "ordinary", changes),
    matchedFiles(filters, "controlPlane", changes),
  ]);
  const ordinarySet = new Set(ordinary);
  const routedSet = new Set(routed);
  return {
    forceAll:
      controlPlane.length > 0 ||
      all.length !== routed.length ||
      all.length !== ordinary.length ||
      Number(reportedCount ?? all.length) >= 3000,
    controlPlane: controlPlane.sort(),
    unknown: all
      .filter((path) => !ordinarySet.has(path) || !routedSet.has(path))
      .sort(),
  };
}

export function workflowViolations(workflow, filters) {
  const errors = [];
  const jobs = workflow.jobs ?? {};
  if (workflow.name !== "CI") errors.push("workflow name must remain CI");
  // Everything below assumes these jobs run before a merge to main.
  errors.push(...triggerBlockers(workflow));
  for (const name of PIN_ORDER_JOBS) {
    try {
      // prettier-ignore
      errors.push(...pinValidationOrderBlockers(workflow, name, PIN_VALIDATOR_COMMAND, null, INSTALL_ACTION));
    } catch (error) {
      errors.push(
        `${name} pin-validation order is unreadable: ${error.message}`,
      );
    }
  }
  if (workflow.env !== undefined || workflow.defaults !== undefined)
    errors.push("workflow runtime changed");
  errors.push(
    ...setErrors("workflow jobs", Object.keys(jobs), [...FIXED_JOBS, "ci"]),
  );
  for (const name of [...FIXED_JOBS, "ci"]) {
    const job = jobs[name] ?? {};
    if (jobs[name]?.["continue-on-error"] !== undefined) {
      errors.push(`${name} must not use job-level continue-on-error`);
    }
    // prettier-ignore
    if (job["runs-on"] !== EXPECTED_RUNNERS[name] || JSON.stringify(job.env ?? null) !== JSON.stringify(EXPECTED_JOB_ENV[name] ?? null) || ["defaults", "strategy", "container", "services", "uses", "environment", "secrets", "with"].some((key) => job[key] !== undefined) || (CONDITIONAL_JOBS.includes(name) && job.needs !== "changes")) errors.push(`${name} job runtime changed`);
    errors.push(...envMutationBlockers(job.steps, name));
  }
  errors.push(
    ...setErrors(
      "conditional jobs",
      Object.entries(jobs)
        .filter(([name, job]) => name !== "ci" && job?.if !== undefined)
        .map(([name]) => name),
      CONDITIONAL_JOBS,
    ),
  );
  // prettier-ignore
  for (const [name, expected] of Object.entries(EXPECTED_CONDITIONS)) if (jobs[name]?.if !== expected) errors.push(`${name} has an invalid if guard`);
  // prettier-ignore
  for (const [name, timeout] of Object.entries(EXPECTED_TIMEOUTS)) if (jobs[name]?.["timeout-minutes"] !== timeout) errors.push(`${name} timeout-minutes must be ${timeout}`);
  const changes = jobs.changes ?? {};
  // prettier-ignore
  if (Object.keys(changes).sort().join() !== "name,outputs,permissions,runs-on,steps,timeout-minutes" || changes["runs-on"] !== "ubuntu-24.04-arm" || JSON.stringify(changes.permissions) !== '{"contents":"read","actions":"read","pull-requests":"read"}') errors.push("changes job runtime changed");
  errors.push(
    ...setErrors("changes outputs", Object.keys(changes.outputs ?? {}), [
      ...FILTER_NAMES,
      "forceAll",
    ]),
  );
  if (changes.outputs?.forceAll !== FORCE_ALL_OUTPUT) {
    errors.push("changes.forceAll output is not pinned to fail-closed counts");
  }
  for (const name of FILTER_NAMES) {
    if (changes.outputs?.[name] !== `\${{ steps.filter.outputs.${name} }}`)
      errors.push(`changes.${name} output changed`);
  }
  // prettier-ignore
  const filterSteps = list(changes.steps).filter((step) => step.id === "filter");
  const filter = filterSteps[0];
  if (filterSteps.length !== 1) errors.push("paths-filter step count changed");
  // prettier-ignore
  if (Object.keys(filter ?? {}).sort().join() !== "id,if,uses,with" || filter?.if !== "${{ !inputs.no_skip_audit }}") errors.push("paths-filter step shape changed");
  if (Object.keys(filter?.with ?? {}).join() !== "filters")
    errors.push("paths-filter inputs changed");
  if (filter?.uses !== DORNY_PIN)
    errors.push("paths-filter action pin changed");
  // prettier-ignore
  if (changes.steps?.length !== 3 || JSON.stringify(changes.steps[0]) !== JSON.stringify(CHECKOUT_STEP) || changes.steps[1] !== filter || JSON.stringify(changes.steps[2]) !== JSON.stringify(TIMELINE_STEP)) errors.push("changes steps changed");
  errors.push(
    ...setErrors("path filters", Object.keys(filters ?? {}), [
      ...FILTER_NAMES,
      "controlPlane",
      "routed",
      "ordinary",
      "all",
    ]),
  );
  if (JSON.stringify(filters?.all) !== JSON.stringify(["**"])) {
    errors.push("all must match every path");
  }
  if (JSON.stringify(filters?.controlPlane) !== JSON.stringify(CONTROL_PLANE))
    errors.push("controlPlane filter changed");
  if (JSON.stringify(filters?.ordinary) !== JSON.stringify(ORDINARY))
    errors.push("ordinary namespace filter changed");
  if (
    JSON.stringify(filters?.routed) !==
    JSON.stringify(FILTER_NAMES.map((name) => filters?.[name]))
  )
    errors.push("routed filter is not the functional-filter union");
  // A namespace a live filter routes but `ordinary` omits forces every job.
  // prettier-ignore
  for (const [name, root] of FILTER_NAMES.flatMap((name) => list(filters?.[name]).flat(Infinity).map((rule) => [name, String(rule).split("/")[0]]))) if (!root.includes("*") && !list(filters?.ordinary).some((rule) => rule === root || rule === `${root}/**`)) errors.push(`ordinary misses routed namespace ${root} from ${name}`);
  for (const name of [...FILTER_NAMES, "controlPlane"]) {
    const rules = filters?.[name];
    if (!Array.isArray(rules)) {
      errors.push(`${name} must be an array`);
      continue;
    }
    if (rules.flat(Infinity).some((rule) => String(rule).startsWith("!"))) {
      errors.push(`${name} must not use exclusion rules`);
    }
  }
  for (const [name, commands] of Object.entries(REQUIRED_COMMANDS)) {
    for (const [command, condition, environment] of commands) {
      const step = (jobs[name]?.steps ?? []).find(
        (candidate) => candidate.run === command,
      );
      // prettier-ignore
      if (!step || (step.if ?? null) !== condition || JSON.stringify(step.env ?? null) !== JSON.stringify(environment ?? null) || Object.keys(step).sort().join() !== [condition == null ? null : "if", environment == null ? null : "env", "name", "run"].filter(Boolean).sort().join()) errors.push(`${name} no longer enforces ${command}`);
    }
  }
  // ADR 0072 splits ten corpus checks across `docs-checks` and `scripts` so a
  // Markdown-only diff still runs them. Every `run:` command in `docs-checks`
  // must also run in `scripts`, under the same `if:` and without
  // `continue-on-error`: otherwise a mixed diff checks less than a
  // Markdown-only one, or the twin runs but stays silent on failure.
  // prettier-ignore
  const twin = (step) => `${step.if ?? ""}\u0000${step.run}`;
  // prettier-ignore
  const scriptRuns = new Set(list(jobs.scripts?.steps).filter((step) => typeof step.run === "string" && step["continue-on-error"] == null).map(twin));
  for (const step of list(jobs["docs-checks"]?.steps)) {
    // prettier-ignore
    if (typeof step.run === "string" && (step["continue-on-error"] != null || !scriptRuns.has(twin(step)))) errors.push(step["continue-on-error"] != null ? `docs-checks command ${step.run} must not be continue-on-error` : `scripts no longer runs the docs-checks command ${step.run}`);
  }
  const ci = jobs.ci ?? {};
  // prettier-ignore
  if (Object.keys(ci).sort().join() !== "if,name,needs,permissions,runs-on,steps,timeout-minutes" || ci["runs-on"] !== "ubuntu-latest" || JSON.stringify(ci.permissions) !== '{"contents":"read","actions":"read"}') errors.push("ci job runtime changed");
  errors.push(...setErrors("ci.needs", list(ci.needs), FIXED_JOBS));
  try {
    const trusted = new Map(
      FIXED_JOBS.map((name) => [
        name,
        CONDITIONAL_JOBS.includes(name) ? jobs[name]?.if : null,
      ]),
    );
    errors.push(...sentinelBlockers(workflow, trusted));
  } catch (error) {
    errors.push(`ci sentinel is malformed: ${error.message}`);
  }
  const gates =
    ci.steps?.filter((step) =>
      String(step.uses ?? "").startsWith("re-actors/alls-green@"),
    ) ?? [];
  const gate = gates.find((step) => step.if === ORDINARY_GATE_IF);
  const auditGate = gates.find((step) => step.if === AUDIT_GATE_IF);
  if (gates.length !== 2 || gates.some((step) => step.uses !== ALLS_GREEN_PIN))
    errors.push("alls-green action pin or split changed");
  // prettier-ignore
  if (ci.steps?.length !== 3 || ci.steps[0] !== gate || ci.steps[1] !== auditGate || JSON.stringify(ci.steps[2]) !== JSON.stringify(TIMELINE_STEP) || Object.keys(gate ?? {}).sort().join() !== "if,uses,with" || Object.keys(auditGate ?? {}).sort().join() !== "if,name,uses,with" || auditGate?.name !== "Require every no-skip job to pass" || JSON.stringify(auditGate?.with) !== '{"jobs":"${{ toJSON(needs) }}"}') errors.push("ci steps changed");
  errors.push(
    ...setErrors(
      "allowed-skips",
      parseActionList(gate?.with?.["allowed-skips"]),
      CONDITIONAL_JOBS,
    ),
  );
  // prettier-ignore
  const expectedGroup = "${{ inputs.no_skip_audit && format('ci-no-skip-{0}', github.run_id) || format('{0}-{1}', github.workflow, github.event_name == 'pull_request' && github.ref || github.sha) }}";
  // prettier-ignore
  if (workflow.concurrency?.group !== expectedGroup || workflow.concurrency?.["cancel-in-progress"] !== "${{ !inputs.no_skip_audit }}") errors.push("workflow concurrency no longer separates audit runs, PR refs, and main SHAs");
  return [...new Set(errors)];
}

// Cross-workflow negative control: exactly one job in the whole of
// .github/workflows may publish the required `ci` check-run name. A decoy job
// named `ci` in a sibling workflow satisfies the ruleset context without
// running a single suite, and nothing inside ci.yml can see it. A workflow
// that fails to parse is an error, not a pass.
export function contextOwnershipViolations(root = ROOT) {
  const errors = [];
  const workflows = [];
  const dir = join(root, ".github/workflows");
  for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/u.test(n))) {
    const path = `.github/workflows/${name}`;
    try {
      // prettier-ignore
      const workflow = yaml.load(readFileSync(join(dir, name), "utf8"), { schema: yaml.CORE_SCHEMA });
      if (!isMapping(workflow)) {
        errors.push(`${path} has no top-level workflow mapping`);
        continue;
      }
      workflows.push({ path, workflow });
    } catch (error) {
      errors.push(`${path} could not be parsed as YAML: ${error.message}`);
    }
  }
  // prettier-ignore
  errors.push(...contextOwnershipBlockers(workflows, REQUIRED_CONTEXT, CONTEXT_OWNER));
  return errors;
}

// Repository-wide negative control: no workflow may use `pull_request_target`,
// which runs base-branch workflow code with the base repository's secrets and a
// write token while the PR chooses what that code builds and tests. The
// Dependabot lane uses an unprivileged `pull_request` classifier and a
// default-branch `workflow_run` writer instead (ADR 0081). This outlived the
// autofix CI-trust checker that used to carry it (issue #2486).
//
// Parsed here rather than imported, for the same reason runnerLabelViolations
// parses locally: this protected, admission-pinned file takes no dependency
// edge onto an unpinned sibling. Every `on:` shape is covered — a scalar, a
// sequence, a mapping, and the YAML `on`→`true` key coercion — and a workflow
// that cannot be parsed is an error, not a pass.
// prettier-ignore
export function pullRequestTargetViolations(root = ROOT) {
  const errors = [];
  const dir = join(root, ".github/workflows");
  for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/u.test(n))) {
    let workflow;
    try {
      workflow = yaml.load(readFileSync(join(dir, name), "utf8"), { schema: yaml.CORE_SCHEMA });
    } catch (error) { errors.push(`${name} could not be parsed as YAML: ${error.message}`); continue; }
    if (!isMapping(workflow)) { errors.push(`${name} has no top-level workflow mapping`); continue; }
    const on = "on" in workflow ? workflow.on : workflow[true];
    const events = typeof on === "string" ? [on] : Array.isArray(on) ? on : isMapping(on) ? Object.keys(on) : [];
    if (events.includes("pull_request_target")) errors.push(`${name} uses pull_request_target, which hands secrets to PR-controlled context by design — use pull_request with an explicit trust gate, or split read-only classification from a default-branch workflow_run writer`);
  }
  return errors;
}

// Negative control: no workflow may name a runs-on label outside the frozen
// allow-list, and the two actionlint self-hosted-runner allow-lists (which
// exist only to acknowledge those same labels to actionlint) must agree.
// prettier-ignore
export function runnerLabelViolations(root = ROOT) {
  const errors = [];
  if (!readFileSync(join(root, ".github/actionlint.yaml")).equals(readFileSync(join(root, ".trunk/configs/actionlint.yaml")))) errors.push(".github/actionlint.yaml and .trunk/configs/actionlint.yaml must be byte-identical");
  const dir = join(root, ".github/workflows");
  for (const name of readdirSync(dir).filter((n) => /\.ya?ml$/u.test(n))) {
    // Parsed locally (not via a shared helper) so this protected,
    // admission-pinned file has no dependency edge onto an unpinned sibling a
    // sampled candidate could rewrite underneath it.
    let workflow;
    try {
      workflow = yaml.load(readFileSync(join(dir, name), "utf8"), { schema: yaml.CORE_SCHEMA });
    } catch (error) { errors.push(`${name} could not be parsed as YAML: ${error.message}`); continue; }
    if (!isMapping(workflow)) { errors.push(`${name} has no top-level workflow mapping`); continue; }
    for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
      if (!isMapping(job) || job["runs-on"] === undefined) continue;
      const runsOn = job["runs-on"];
      // A reusable-workflow-call job (no runs-on) is skipped above. Every
      // other job must name exactly one allowed string label — a sequence or
      // {group, labels} form is a self-hosted selector, never a free hosted
      // one, so it is rejected outright rather than inspected label-by-label.
      if (typeof runsOn !== "string" || !ALLOWED_RUNNER_LABELS.includes(runsOn)) errors.push(`${name}:${jobName} runs-on ${JSON.stringify(runsOn)} is not in ALLOWED_RUNNER_LABELS`);
    }
  }
  return errors;
}

async function main() {
  const { workflow, filters } = await loadCi();
  const errors = [
    ...workflowViolations(workflow, filters),
    ...contextOwnershipViolations(),
    ...pullRequestTargetViolations(),
    ...runnerLabelViolations(),
  ];
  if (errors.length > 0) {
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log("CI contract OK");
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
