#!/usr/bin/env bash
# Boot script for the self-hosted indexer VM. Runs on every boot.
# It never formats a data disk that should hold data: a blank disk only gets a
# filesystem when instance metadata indexer-format-data-disk is "true".
set -euo pipefail

readonly DATA_DEVICE=/dev/disk/by-id/google-indexer-data
readonly DATA_MOUNT=/var/lib/postgresql
readonly APP_DIR=/opt/indexer
readonly MD_URL=http://metadata.google.internal/computeMetadata/v1/instance/attributes
# Docker's published apt release key. First boot fetches it over HTTPS and
# refuses any key with a different fingerprint.
readonly DOCKER_KEY_FPR=9DC858229FC7DD38854AE2D88D81803C0EBFCD88

metadata() {
  curl -fsS -H "Metadata-Flavor: Google" "${MD_URL}/$1"
}

install_docker() {
  if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
    return
  fi
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg \
    | gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  # Exactly one primary key, and it must be Docker's: apt trusts every key in
  # the file.
  local gnupg_home primaries
  gnupg_home="$(mktemp -d)"
  # trunk-ignore(codespell/misspelled): the awk program names GnuPG's fingerprint record type.
  primaries="$(gpg --homedir "${gnupg_home}" --show-keys --with-colons /etc/apt/keyrings/docker.gpg | awk -F: '$1 == "pub" { want = 1; next } want && $1 == "fpr" { print $10; want = 0 }')"
  rm -rf "${gnupg_home}"
  if [[ "${primaries}" != "${DOCKER_KEY_FPR}" ]]; then
    echo "Docker apt key is not ${DOCKER_KEY_FPR}; refusing to install Docker." >&2
    rm -f /etc/apt/keyrings/docker.gpg
    exit 1
  fi
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian bookworm stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
}

mount_data_disk() {
  if ! blkid "${DATA_DEVICE}" >/dev/null 2>&1; then
    if [[ "$(metadata indexer-format-data-disk)" != "true" ]]; then
      echo "Data disk has no filesystem and formatting is not allowed. Leaving the stack down." >&2
      exit 1
    fi
    mkfs.ext4 -m 0 -E lazy_itable_init=0,lazy_journal_init=0,discard "${DATA_DEVICE}"
  fi
  mkdir -p "${DATA_MOUNT}"
  if ! mountpoint -q "${DATA_MOUNT}"; then
    mount -o discard,defaults "${DATA_DEVICE}" "${DATA_MOUNT}"
  fi
  if ! grep -q "${DATA_DEVICE}" /etc/fstab; then
    echo "${DATA_DEVICE} ${DATA_MOUNT} ext4 discard,defaults,nofail 0 2" >> /etc/fstab
  fi
  # Docker restarts the stack on boot before this script runs. Without the
  # mounted data disk, Postgres would start an empty database on the boot disk.
  install -d /etc/systemd/system/docker.service.d
  printf '[Unit]\nRequiresMountsFor=%s\n' "${DATA_MOUNT}" \
    > /etc/systemd/system/docker.service.d/10-data-disk.conf
  systemctl daemon-reload
  mkdir -p "${DATA_MOUNT}/envio-cache" "${DATA_MOUNT}/caddy"
  # The indexer image runs as node (uid 1000).
  chown 1000:1000 "${DATA_MOUNT}/envio-cache"
}

write_app_files() {
  install -d -m 0750 "${APP_DIR}"
  metadata indexer-compose > "${APP_DIR}/compose.yaml"
  metadata indexer-caddyfile > "${APP_DIR}/Caddyfile"
  umask 077
  {
    gcloud secrets versions access latest --secret "$(metadata indexer-secret)"
    echo
    echo "INDEXER_IMAGE=$(metadata indexer-image)"
    echo "INDEXER_DOMAIN=$(metadata indexer-domain)"
  } > "${APP_DIR}/.env"
}

start_stack() {
  gcloud auth configure-docker "$(metadata indexer-registry)" --quiet
  cd "${APP_DIR}"
  docker compose pull
  docker compose up -d --remove-orphans
}

main() {
  install_docker
  mount_data_disk
  write_app_files
  start_stack
}

main "$@"
