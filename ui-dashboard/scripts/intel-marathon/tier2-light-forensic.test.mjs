import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ADDRESS = `0x${"1".repeat(40)}`;
// CLUSTER_7DC0_DEPLOYER, which the script always queues.
const CLUSTER_DEPLOYER = "0x7dc08ec28f299c062d2941de1f9cfb741df8f022";
const offlinePreload = fileURLToPath(
  new URL("./fixtures/tier2-offline.mjs", import.meta.url),
);
const script = fileURLToPath(
  new URL("./tier2-light-forensic.mjs", import.meta.url),
);

function runOffline(scenario) {
  const cwd = mkdtempSync(join(tmpdir(), "tier2-offline-"));
  try {
    const file = join(cwd, "state.json");
    writeFileSync(
      file,
      JSON.stringify({
        labels: {},
        intel_deep: {},
        editedMeanwhile: {},
        counterpartiesStatus: 200,
        ...scenario,
      }),
    );
    const run = spawnSync(
      process.execPath,
      ["--import", offlinePreload, script],
      {
        cwd,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          PATH: process.env.PATH,
          TIER2_OFFLINE_STATE: file,
          UPSTASH_REDIS_REST_URL: "https://redis.invalid",
          UPSTASH_REDIS_REST_TOKEN: "offline",
          ARKHAM_API_KEY: "offline",
        },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    return { ...JSON.parse(readFileSync(file, "utf8")), stdout: run.stdout };
  } finally {
    rmSync(cwd, { recursive: true });
  }
}

const arkhamLabel = {
  name: "Old name",
  tags: ["arkham"],
  source: "arkham",
  updatedAt: "2026-01-01T00:00:00Z",
};
const humanLabel = {
  name: "Human name",
  tags: ["vip"],
  notes: "Checked by hand",
  isPublic: true,
  updatedAt: "2026-02-02T00:00:00Z",
};

describe("tier2-light-forensic", () => {
  it("leaves an address open when its counterparties cannot be fetched", () => {
    const { intel_deep, stdout } = runOffline({
      labels: { [ADDRESS]: arkhamLabel },
      counterpartiesStatus: 500,
    });
    expect(intel_deep).toEqual({});
    expect(stdout).toMatch(/errors:\s+[1-9]/);
  });

  it("stores an address Arkham does not know", () => {
    const { intel_deep } = runOffline({
      labels: { [ADDRESS]: arkhamLabel },
      counterpartiesStatus: 404,
    });
    expect(intel_deep[ADDRESS].counterparties).toBeNull();
  });

  it("refreshes an unchanged Arkham label", () => {
    const { labels, intel_deep } = runOffline({
      labels: { [ADDRESS]: arkhamLabel },
    });
    expect(labels[ADDRESS].updatedAt).not.toBe(arkhamLabel.updatedAt);
    expect(intel_deep[ADDRESS]).toBeDefined();
  });

  it("keeps a label that a person edits during the run", () => {
    const { labels, intel_deep } = runOffline({
      labels: { [ADDRESS]: arkhamLabel },
      editedMeanwhile: { [ADDRESS]: humanLabel },
    });
    expect(labels[ADDRESS]).toEqual(humanLabel);
    expect(intel_deep[ADDRESS]).toBeDefined();
  });

  it("leaves a manual label alone and still stores the record", () => {
    const { labels, intel_deep } = runOffline({
      labels: { [CLUSTER_DEPLOYER]: humanLabel },
    });
    expect(labels[CLUSTER_DEPLOYER]).toEqual(humanLabel);
    expect(intel_deep[CLUSTER_DEPLOYER]).toBeDefined();
  });

  it("keeps a label that a person adds during the run", () => {
    const { labels } = runOffline({
      editedMeanwhile: { [CLUSTER_DEPLOYER]: humanLabel },
    });
    expect(labels[CLUSTER_DEPLOYER]).toEqual(humanLabel);
  });
});
