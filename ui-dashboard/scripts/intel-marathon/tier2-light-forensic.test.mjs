import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mergeTier2Label } from "./tier2-labels.mjs";

const ADDRESS = `0x${"1".repeat(40)}`;
// CLUSTER_7DC0_DEPLOYER, which the script always queues.
const CLUSTER_DEPLOYER = "0x7dc08ec28f299c062d2941de1f9cfb741df8f022";
const offlinePreload = fileURLToPath(
  new URL("./fixtures/tier2-offline.mjs", import.meta.url),
);
const script = fileURLToPath(
  new URL("./tier2-light-forensic.mjs", import.meta.url),
);

function runOffline(scenario, { args = [], failedBefore, exitCode = 0 } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "tier2-offline-"));
  try {
    const file = join(cwd, "state.json");
    const failedFile = join(cwd, ".intel-marathon/tier2-failed.json");
    if (failedBefore) {
      mkdirSync(join(cwd, ".intel-marathon"));
      writeFileSync(failedFile, JSON.stringify(failedBefore));
    }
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
      ["--import", offlinePreload, script, ...args],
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
    expect(run.status, run.stderr).toBe(exitCode);
    return {
      ...JSON.parse(readFileSync(file, "utf8")),
      failed: existsSync(failedFile)
        ? JSON.parse(readFileSync(failedFile, "utf8"))
        : [],
      stdout: run.stdout,
    };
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
const refreshed = {
  ...arkhamLabel,
  name: "Refreshed",
  tags: ["exchange"],
  notes: "From the refresh",
  updatedAt: "2026-02-02T00:00:00Z",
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
    const { intel_deep, failed, stdout } = runOffline({
      labels: { [ADDRESS]: arkhamLabel },
      counterpartiesStatus: 500,
    });
    expect(intel_deep).toEqual({});
    expect(failed.sort()).toEqual([ADDRESS, CLUSTER_DEPLOYER]);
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

  it("merges its tags when another refresh changed the label during the run", () => {
    const { labels } = runOffline({
      labels: { [ADDRESS]: arkhamLabel },
      editedMeanwhile: { [ADDRESS]: refreshed },
    });
    expect(labels[ADDRESS]).toMatchObject({
      name: "Refreshed",
      notes: "From the refresh",
    });
    expect(labels[ADDRESS].tags).toEqual(["exchange", "derived-tag"]);
    expect(labels[ADDRESS].updatedAt).not.toBe(refreshed.updatedAt);
  });

  it("only adds to an Arkham label that a person edits during the run", () => {
    const tags = Array.from({ length: 19 }, (_, i) => `own-${i}`);
    const edited = { ...refreshed, name: "", tags };
    const run = (before) =>
      runOffline({
        labels: { [ADDRESS]: { ...arkhamLabel, tags: before } },
        editedMeanwhile: { [ADDRESS]: edited },
      }).labels[ADDRESS];
    expect(run(["arkham"])).toMatchObject({
      name: "",
      tags: [...tags, "derived-tag"],
    });
    // The person removed the tag that this run derived again.
    expect(run(["arkham", "derived-tag"]).tags).toEqual(tags);
  });

  it.each(["while it is queued", "while the queue is built"])(
    "leaves a label deleted that a person deletes %s",
    (moment) => {
      const { labels, intel_deep } = runOffline({
        labels: { [ADDRESS]: arkhamLabel },
        [moment === "while it is queued"
          ? "editedMeanwhile"
          : "editedAfterFirstRead"]: { [ADDRESS]: null },
      });
      expect(labels[ADDRESS]).toBeNull();
      expect(intel_deep[ADDRESS]).toBeDefined();
    },
  );

  it("fits its own tags in when a refresh filled the list", () => {
    const merged = mergeTier2Label(
      { tags: ["type:contract"], arkhamTags: ["raw-1", "raw-2"] },
      {
        ...refreshed,
        tags: [
          "raw-1",
          "raw-2",
          ...Array.from({ length: 18 }, (_, i) => `t${i}`),
        ],
      },
      arkhamLabel,
    );
    expect(merged.tags).toHaveLength(20);
    expect(merged.tags).toContain("type:contract");
  });

  it("starts an address over when the run dies before its tags are merged", () => {
    const { intel_deep } = runOffline(
      {
        labels: { [ADDRESS]: arkhamLabel },
        editedMeanwhile: { [ADDRESS]: refreshed },
        failLabelReread: true,
      },
      { exitCode: 1 },
    );
    expect(intel_deep[ADDRESS]).toBeUndefined();
  });

  it("leaves an address open when its label changes on every attempt", () => {
    const { labels, intel_deep, failed } = runOffline({
      labels: { [ADDRESS]: arkhamLabel },
      editedMeanwhile: { [ADDRESS]: refreshed },
      refreshAfterReread: true,
    });
    expect(labels[ADDRESS].tags).toEqual(["exchange"]);
    expect(intel_deep[ADDRESS]).toBeUndefined();
    expect(failed).toEqual([ADDRESS]);
  });

  it("queues an address that failed before behind the untried ones", () => {
    // The deployer ranks first, so without the list it takes the only slot.
    const { intel_deep, failed } = runOffline(
      {
        labels: { [ADDRESS]: arkhamLabel },
        failing: CLUSTER_DEPLOYER,
        counterpartiesStatus: 500,
      },
      { args: ["--limit", "1"], failedBefore: [CLUSTER_DEPLOYER] },
    );
    expect(Object.keys(intel_deep)).toEqual([ADDRESS]);
    expect(failed).toEqual([CLUSTER_DEPLOYER]);
  });

  it("takes turns between addresses that keep failing", () => {
    // The deployer ranks first, but the other one waited longer.
    const { failed } = runOffline(
      { labels: { [ADDRESS]: arkhamLabel }, counterpartiesStatus: 500 },
      {
        args: ["--limit", "1"],
        failedBefore: [ADDRESS, CLUSTER_DEPLOYER],
      },
    );
    expect(failed).toEqual([CLUSTER_DEPLOYER, ADDRESS]);
  });

  it("does not bring back a label that was deleted after its address failed", () => {
    const gone = `0x${"2".repeat(40)}`;
    const { labels, intel_deep } = runOffline({}, { failedBefore: [gone] });
    expect(labels[gone]).toBeUndefined();
    expect(intel_deep[gone]).toBeUndefined();
  });

  it("forgets a failure once the address is stored", () => {
    const { failed } = runOffline({}, { failedBefore: [CLUSTER_DEPLOYER] });
    expect(failed).toEqual([]);
  });
});
