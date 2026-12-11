#!/usr/bin/env bash
# Shared by the lock resolver and the locked image build.
apt_update_retry() {
  local attempt delay
  for attempt in 1 2 3 4 5 6; do
    if apt-get "${APT_OPTS[@]}" update; then
      return 0
    fi
    (( attempt < 6 )) || return 1
    rm -rf /var/lib/apt/lists/partial/*
    delay=$(( attempt * 10 ))
    echo "apt-get update failed (attempt $attempt/6); retrying in ${delay}s..." >&2
    sleep "$delay"
  done
}

apt_install_retry() {
  local attempt delay
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if apt-get "${APT_OPTS[@]}" install -y --no-install-recommends --download-only "$@"; then
      apt-get "${APT_OPTS[@]}" install -y --no-install-recommends --no-download "$@"
      return 0
    fi
    (( attempt < 10 )) || return 1
    rm -rf /var/cache/apt/archives/partial/*
    delay=$(( attempt * 10 ))
    if (( delay > 60 )); then delay=60; fi
    echo "apt-get download failed (attempt $attempt/10); retrying remaining packages in ${delay}s..." >&2
    sleep "$delay"
  done
}

configure_snapshot() {
  local snapshot="$1" ca="$2"
  [[ "$snapshot" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
  [[ -s "$ca" && -f /usr/share/keyrings/ubuntu-archive-keyring.gpg ]]
  export DEBIAN_FRONTEND=noninteractive
  rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list
  rm -rf /var/lib/apt/lists/*
  for suite in noble noble-updates noble-security; do
    printf 'deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg check-valid-until=no] https://snapshot.ubuntu.com/ubuntu/%s %s main universe\n' "$snapshot" "$suite"
  done > /etc/apt/sources.list
  APT_OPTS=(
    -o "Acquire::https::CaInfo=$ca"
    -o Acquire::https::Pipeline-Depth=0
    -o Acquire::http::Pipeline-Depth=0
    -o Acquire::Retries=5
    -o Acquire::https::Timeout=60
    -o APT::Keep-Downloaded-Packages=true
  )
  apt_update_retry
}
installed_inventory() {
  dpkg-query -W -f='${binary:Package}=${Version}\n' | LC_ALL=C sort
}
