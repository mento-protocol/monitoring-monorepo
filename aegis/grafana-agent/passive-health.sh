#!/bin/sh
# Answer one HTTP request on the public port. socat starts this per connection.
# Only the health paths exist here: Alloy itself listens on loopback, so its
# UI, API, and metrics are not reachable from outside the container.
# COLLECTOR_ADDR is empty while the version is passive. App Engine
# infrastructure probes succeed in both modes; collector health follows Alloy.

set -eu

IFS=' ' read -r _method path _protocol || exit 0

# Read the request headers before answering: closing a socket with unread
# input can reset the connection before the client has the response.
carriage_return=$(printf '\r')
while IFS= read -r header; do
  [ -n "${header%"${carriage_return}"}" ] || break
done

case "${path}" in
  /_ah/health | /_ah/warmup)
    status="200 OK"
    body="ok"
    ;;
  /-/healthy)
    if [ -z "${COLLECTOR_ADDR:-}" ]; then
      status="200 OK"
      body="collector-passive"
    elif curl -fsS --max-time 5 "http://${COLLECTOR_ADDR}/-/healthy" >/dev/null 2>&1; then
      status="200 OK"
      body="collector-active"
    else
      status="503 Service Unavailable"
      body="collector unhealthy"
    fi
    ;;
  *)
    status="404 Not Found"
    body="not found"
    ;;
esac

printf 'HTTP/1.1 %s\r\nContent-Type: text/plain\r\nContent-Length: %s\r\nConnection: close\r\n\r\n%s' \
  "${status}" "${#body}" "${body}"
