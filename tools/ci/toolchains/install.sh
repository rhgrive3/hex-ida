#!/usr/bin/env bash
set -euo pipefail
snapshot="$1"
lock="$2"
# Ubuntu snapshot date (UTC), not an arbitrary URL.
[[ "$snapshot" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
read -r -a packages <<< "$lock"
(( ${#packages[@]} > 0 ))
for package in "${packages[@]}"; do
  [[ "$package" =~ ^[a-z0-9][a-z0-9+.-]*=[A-Za-z0-9.+:~_-]+$ ]]
done
# Remove default mutable repositories. Retain the base's archive trust roots.
rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list
printf 'deb [check-valid-until=no] https://snapshot.ubuntu.com/ubuntu/%s noble main universe\n' "$snapshot" > /etc/apt/sources.list
printf 'deb [check-valid-until=no] https://snapshot.ubuntu.com/ubuntu/%s noble-updates main universe\n' "$snapshot" >> /etc/apt/sources.list
printf 'deb [check-valid-until=no] https://snapshot.ubuntu.com/ubuntu/%s noble-security main universe\n' "$snapshot" >> /etc/apt/sources.list
apt-get update
apt-get install -y --no-install-recommends "${packages[@]}"
dpkg-query -W -f='${Package}=${Version}\n' | LC_ALL=C sort > /hex-toolchain-packages.lock
rm -rf /var/lib/apt/lists/*
