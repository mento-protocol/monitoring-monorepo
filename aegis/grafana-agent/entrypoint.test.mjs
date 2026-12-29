import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const agentDir = path.dirname(fileURLToPath(import.meta.url));
const entrypoint = path.join(agentDir, 'entrypoint.sh');
const passiveHealth = path.join(agentDir, 'passive-health.sh');

function runActivationCheck(
  versionsJson,
  nextPageJson = '',
  thirdPageJson = '',
) {
  return spawnSync(
    'sh',
    [
      '-c',
      `ENTRYPOINT_SOURCE_ONLY=1 GAE_VERSION=target . "$1"
VERSIONS_JSON="$2"
NEXT_PAGE_JSON="$3"
THIRD_PAGE_JSON="$4"
get_access_token() { printf '%s' token; }
curl() {
  case "$*" in
    *"/versions?"*) printf '%s\n' "entrypoint-test: versions-request" >&2 ;;
  esac
  case "$*" in
    *"pageToken=page%203"*)
      [ -n "$THIRD_PAGE_JSON" ] || return 1
      printf '%s' "$THIRD_PAGE_JSON"
      ;;
    *"pageToken=page%2B2%2F%3D"*)
      [ -n "$NEXT_PAGE_JSON" ] || return 1
      printf '%s' "$NEXT_PAGE_JSON"
      ;;
    *"/versions?view=BASIC&pageSize=200"*) printf '%s' "$VERSIONS_JSON" ;;
    *) printf '%s' '{"split":{"allocations":{"target":1}}}' ;;
  esac
}
activation_is_safe`,
      'sh',
      entrypoint,
      versionsJson,
      nextPageJson,
      thirdPageJson,
    ],
    { encoding: 'utf8' },
  );
}

test('activation requires an exhaustive inventory with every peer stopped', () => {
  const safe = runActivationCheck(
    '{"versions":[{"id":"target","servingStatus":"SERVING"},{"id":"old","servingStatus":"STOPPED"}]}',
  );
  assert.equal(safe.status, 0, safe.stderr);

  const paginatedSafe = runActivationCheck(
    '{"versions":[{"id":"target","servingStatus":"SERVING"}],"nextPageToken":"page+2/="}',
    '{"versions":[{"id":"old","servingStatus":"STOPPED"}]}',
  );
  assert.equal(paginatedSafe.status, 0, paginatedSafe.stderr);
  assert.equal(
    paginatedSafe.stderr.match(/entrypoint-test: versions-request/gu)?.length,
    2,
  );

  const missingPage = runActivationCheck(
    '{"versions":[{"id":"target","servingStatus":"SERVING"}],"nextPageToken":"page+2/="}',
  );
  assert.equal(missingPage.status, 2);

  const activePeerOnFirstPage = runActivationCheck(
    '{"versions":[{"id":"target","servingStatus":"SERVING"},{"id":"old","servingStatus":"SERVING"}]}',
  );
  assert.equal(activePeerOnFirstPage.status, 1);

  const activePeerOnNextPage = runActivationCheck(
    '{"versions":[{"id":"target","servingStatus":"SERVING"}],"nextPageToken":"page+2/="}',
    '{"versions":[{"id":"old","servingStatus":"SERVING"}]}',
  );
  assert.equal(activePeerOnNextPage.status, 1);

  const threePages = runActivationCheck(
    '{"versions":[{"id":"target","servingStatus":"SERVING"}],"nextPageToken":"page+2/="}',
    '{"versions":[{"id":"old-1","servingStatus":"STOPPED"}],"nextPageToken":"page 3"}',
    '{"versions":[{"id":"old-2","servingStatus":"STOPPED"}]}',
  );
  assert.equal(threePages.status, 0, threePages.stderr);
  assert.equal(
    threePages.stderr.match(/entrypoint-test: versions-request/gu)?.length,
    3,
  );

  const repeatedPageToken = runActivationCheck(
    '{"versions":[{"id":"target","servingStatus":"SERVING"}],"nextPageToken":"page+2/="}',
    '{"versions":[{"id":"old","servingStatus":"STOPPED"}],"nextPageToken":"page+2/="}',
  );
  assert.equal(repeatedPageToken.status, 2);
  assert.match(repeatedPageToken.stderr, /repeated a page token/u);
  assert.equal(
    repeatedPageToken.stderr.match(/entrypoint-test: versions-request/gu)
      ?.length,
    2,
  );
});

// Runs the real supervisor loop with one answer per poll: "ok", "fail" (the
// API cannot be read), "garbled", the same for one request only, "peer" (another version serves) or "moved"
// (the traffic went to another version). "+crash" after an answer ends the
// listener during that poll. Returns what the loop did, in order.
function superviseThrough(polls) {
  const run = spawnSync(
    'sh',
    [
      '-c',
      `ENTRYPOINT_SOURCE_ONLY=1 GAE_VERSION=target . "$1"
shift
get_access_token() { [ "$answer" != token-fail ] && printf '%s' token; }
curl() {
  case "$answer:$*" in
    fail:*|versions-fail:*"/versions?"*) return 22 ;;
    garbled:*|versions-garbled:*"/versions?"*) printf '%s' '<html>' ;;
    peer:*"/versions?"*) printf '%s' '{"versions":[{"id":"old","servingStatus":"SERVING"}]}' ;;
    *"/versions?"*) printf '%s' '{"versions":[{"id":"target","servingStatus":"SERVING"}]}' ;;
    moved:*) printf '%s' '{"split":{"allocations":{"new":1}}}' ;;
    *) printf '%s' '{"split":{"allocations":{"target":1}}}' ;;
  esac
}
serve_health() {
  [ "$health_target:$health_pid" = "$1:up" ] || echo "serve\${1:+ alloy}@$poll"
  health_target=$1
  health_pid=up
}
start_alloy() { alloy_pid=$$; echo "start@$poll"; serve_health "$ALLOY_ADDR"; }
stop_alloy() { [ -z "$alloy_pid" ] || echo "stop@$poll"; alloy_pid=""; }
poll=1
answers="$*"
answer="$1"
sleep() {
  answers="\${answers#* }"
  answer="\${answers%% *}"
  case "$answer" in *+crash) health_pid=""; answer="\${answer%+crash}" ;; esac
  [ "$answer" != end ] || { trap - EXIT; exit 0; }
  poll=$((poll + 1))
}
main`,
      'sh',
      entrypoint,
      ...polls,
      'end',
    ],
    { encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim().split('\n').filter(Boolean);
}

test('a running collector survives an unreadable activation state', () => {
  assert.deepEqual(
    superviseThrough(['ok', 'ok', 'ok', 'fail', 'garbled', 'fail', 'ok']),
    ['serve@1', 'start@3', 'serve alloy@3'],
  );
});

for (const answer of ['token-fail', 'versions-fail', 'versions-garbled']) {
  test(`a running collector survives ${answer}`, () => {
    assert.deepEqual(superviseThrough(['ok', 'ok', 'ok', answer, 'ok']), [
      'serve@1',
      'start@3',
      'serve alloy@3',
    ]);
  });
}

test('a running collector stops at once when it may no longer collect', () => {
  assert.deepEqual(superviseThrough(['ok', 'ok', 'ok', 'moved']), [
    'serve@1',
    'start@3',
    'serve alloy@3',
    'stop@4',
    'serve@4',
  ]);
  assert.deepEqual(superviseThrough(['ok', 'ok', 'ok', 'fail', 'peer']), [
    'serve@1',
    'start@3',
    'serve alloy@3',
    'stop@5',
    'serve@5',
  ]);
});

test('starting still needs three readable answers in a row', () => {
  assert.deepEqual(
    superviseThrough(['ok', 'ok', 'fail', 'ok', 'ok', 'ok', 'ok']),
    ['serve@1', 'start@6', 'serve alloy@6'],
  );
});

test('passive mode satisfies container health but exposes an inactive sentinel', () => {
  const passive = spawnSync('sh', [passiveHealth], {
    encoding: 'utf8',
    input: 'GET /-/healthy HTTP/1.1\r\nHost: localhost\r\n\r\n',
  });
  assert.equal(passive.status, 0, passive.stderr);
  assert.match(passive.stdout, /HTTP\/1\.1 200 OK/u);
  assert.match(passive.stdout, /collector-passive$/u);
});

test('the supervisor restarts a listener that died', () => {
  assert.deepEqual(
    superviseThrough(['ok+crash', 'ok+crash', 'ok', 'ok+crash']),
    ['serve@1', 'serve@2', 'start@3', 'serve alloy@3', 'serve alloy@4'],
  );
});

test('the handler reads all request headers and nothing after them', () => {
  const run = spawnSync('sh', ['-c', 'sh "$1"; cat', 'sh', passiveHealth], {
    encoding: 'utf8',
    input: 'GET /-/healthy HTTP/1.1\r\nHost: localhost\r\nA: b\r\n\r\nrest',
  });
  assert.match(run.stdout, /collector-passiverest$/u);
});

// Answers one request like the public listener does while Alloy runs. The
// handler reaches the local Alloy through `curl`, replaced here on PATH.
function answerWhileActive(target, alloyHealthy = true) {
  const bin = mkdtempSync(path.join(tmpdir(), 'alloy-health-'));
  const calls = path.join(bin, 'calls');
  writeFileSync(
    path.join(bin, 'curl'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >>"${calls}"\nexit ${alloyHealthy ? 0 : 22}\n`,
    { mode: 0o755 },
  );
  try {
    const run = spawnSync('sh', [passiveHealth], {
      encoding: 'utf8',
      env: {
        ...process.env,
        COLLECTOR_ADDR: '127.0.0.1:12345',
        PATH: `${bin}:${process.env.PATH}`,
      },
      input: `GET ${target} HTTP/1.1\r\nHost: localhost\r\n\r\n`,
    });
    assert.equal(run.status, 0, run.stderr);
    return {
      response: run.stdout,
      upstream: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
    };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test('active mode reports the health of the local collector', () => {
  const healthy = answerWhileActive('/-/healthy');
  assert.match(healthy.response, /^HTTP\/1\.1 200 OK\r\n/u);
  assert.doesNotMatch(healthy.response, /collector-passive/u);
  assert.match(healthy.upstream, /http:\/\/127\.0\.0\.1:12345\/-\/healthy/u);

  const unhealthy = answerWhileActive('/-/healthy', false);
  assert.match(unhealthy.response, /^HTTP\/1\.1 503 /u);

  const infrastructure = answerWhileActive('/_ah/health', false);
  assert.match(infrastructure.response, /^HTTP\/1\.1 200 OK\r\n/u);
});

test('no other path is served or forwarded in either mode', () => {
  for (const target of [
    '/',
    '/metrics',
    '/-/ready',
    '/-/reload',
    '/-/alloy/',
    '/-/healthy/',
    '/-/healthy?x=1',
    '/-/healthy/../alloy/',
    '//-/healthy',
    'http://localhost/-/healthy',
    '*',
  ]) {
    const active = answerWhileActive(target);
    assert.match(active.response, /^HTTP\/1\.1 404 /u, target);
    assert.equal(active.upstream, '', target);

    const passive = spawnSync('sh', [passiveHealth], {
      encoding: 'utf8',
      input: `GET ${target} HTTP/1.1\r\nHost: localhost\r\n\r\n`,
    });
    assert.match(passive.stdout, /^HTTP\/1\.1 404 /u, target);
  }
});

// Runs the real functions with `socat` stubbed as a long-running process that
// records the environment it was started with.
function runHealthListener(script) {
  const dir = mkdtempSync(path.join(tmpdir(), 'alloy-listener-'));
  const log = path.join(dir, 'log');
  writeFileSync(
    path.join(dir, 'socat'),
    `#!/bin/sh\necho "listen addr=[$COLLECTOR_ADDR] password=[\${GRAFANA_AGENT_PASSWORD:-}]" >>"${log}"\nexec sleep 30\n`,
    { mode: 0o755 },
  );
  try {
    const run = spawnSync(
      'sh',
      [
        '-c',
        `ENTRYPOINT_SOURCE_ONLY=1 GAE_VERSION=target . "$1"
LOG="$2"
started() { while [ "$(grep -c listen "$LOG" 2>/dev/null)" != "$1" ]; do sleep 0.05; done; }
${script}`,
        'sh',
        entrypoint,
        log,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        timeout: 20_000,
      },
    );
    assert.equal(run.status, 0, run.stderr);
    return readFileSync(log, 'utf8').trim().split('\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the listener switches with the collector and restarts after a crash', () => {
  assert.deepEqual(
    runHealthListener(`serve_health ""; started 1
serve_health ""
serve_health "$ALLOY_ADDR"; started 2
kill "$health_pid"; wait "$health_pid" || true
serve_health "$health_target"; started 3
serve_health ""; started 4`),
    [
      'listen addr=[] password=[]',
      'listen addr=[127.0.0.1:12345] password=[]',
      'listen addr=[127.0.0.1:12345] password=[]',
      'listen addr=[] password=[]',
    ],
  );
});

test('activation keeps the credentials away from the public listener', () => {
  assert.deepEqual(
    runHealthListener(`get_access_token() { printf token; }
fetch_secret() { printf secret; }
start_alloy 2>/dev/null; started 1`),
    ['listen addr=[127.0.0.1:12345] password=[]'],
  );
});
