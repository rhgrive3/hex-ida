#!/usr/bin/env bash
# Shared by the lock resolver and the locked image build.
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
  APT_OPTS=(-o "Acquire::https::CaInfo=$ca" -o Acquire::Retries=3 -o Acquire::https::Timeout=45)
  apt-get "${APT_OPTS[@]}" -o APT::Update::Error-Mode=any update
}
installed_inventory() {
  dpkg-query -W -f='${binary:Package}=${Version}\n' | LC_ALL=C sort
}
