import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
// (the traffic went to another version). Returns what the loop did, in order.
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
start_passive() { :; }
start_alloy() { alloy_pid=$$; echo "start@$poll"; }
stop_alloy() { [ -z "$alloy_pid" ] || echo "stop@$poll"; alloy_pid=""; }
poll=1
answers="$*"
answer="$1"
sleep() {
  answers="\${answers#* }"
  answer="\${answers%% *}"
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
    ['start@3'],
  );
});

for (const answer of ['token-fail', 'versions-fail', 'versions-garbled']) {
  test(`a running collector survives ${answer}`, () => {
    assert.deepEqual(superviseThrough(['ok', 'ok', 'ok', answer, 'ok']), [
      'start@3',
    ]);
  });
}

test('a running collector stops at once when it may no longer collect', () => {
  assert.deepEqual(superviseThrough(['ok', 'ok', 'ok', 'moved']), [
    'start@3',
    'stop@4',
  ]);
  assert.deepEqual(superviseThrough(['ok', 'ok', 'ok', 'fail', 'peer']), [
    'start@3',
    'stop@5',
  ]);
});

test('starting still needs three readable answers in a row', () => {
  assert.deepEqual(
    superviseThrough(['ok', 'ok', 'fail', 'ok', 'ok', 'ok', 'ok']),
    ['start@6'],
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

  const collectorRoute = spawnSync('sh', [passiveHealth], {
    encoding: 'utf8',
    input: 'GET /-/alloy HTTP/1.1\r\nHost: localhost\r\n\r\n',
  });
  assert.equal(collectorRoute.status, 0, collectorRoute.stderr);
  assert.match(collectorRoute.stdout, /503 Service Unavailable/u);
});
