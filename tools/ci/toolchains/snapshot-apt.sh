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

# Signed snapshot indexes remain the only source of versions and hashes.
# On a pool-object HTTP 5xx, recover the exact bytes from official Ubuntu
# archive transport; do not substitute a newer version or change indexes.
install_snapshot_packages() {
  local log plan uri file size hash extra relative count=0
  log="$(mktemp)"
  if apt-get "${APT_OPTS[@]}" install -y --download-only --no-install-recommends "$@" >"$log" 2>&1; then
    cat "$log"; rm -f "$log"
  else
    cat "$log"
    if ! awk '
      /Failed to fetch / {
        n++; line=$0; sub(/^.*Failed to fetch /,"",line);
        split(line,f,/[[:space:]]+/);
        if(f[1] !~ /^https:\/\/snapshot\.ubuntu\.com\/ubuntu\/[0-9]+T[0-9]+Z\/pool\// || f[2] !~ /^50[0234]$/) bad=1
      }
      /Hash Sum mismatch|NO_PUBKEY|BADSIG|EXPKEYSIG|GPG error|not signed|unauthenticated/ {bad=1}
      END {exit !(n>0&&!bad)}
    ' "$log"; then rm -f "$log"; return 1; fi
    rm -f "$log"
    plan="$(apt-get "${APT_OPTS[@]}" -o Acquire::ForceHash=SHA256 --print-uris install -y --download-only --no-install-recommends "$@")" || return 1
    while read -r uri file size hash extra; do
      [[ "$uri" == \'* ]] || continue
      uri="${uri#\'}"; uri="${uri%\'}"
      [[ "$uri" =~ ^https://snapshot\.ubuntu\.com/ubuntu/[0-9]{8}T[0-9]{6}Z/(pool/[A-Za-z0-9_.+%~:/-]+)$ ]] || return 1
      relative="${BASH_REMATCH[1]}"
      [[ "$relative" != *..* && "$file" =~ ^[A-Za-z0-9_.+%~:-]+\.deb$ && "$size" =~ ^[0-9]+$ && "$hash" =~ ^SHA256:[a-fA-F0-9]{64}$ && -z "$extra" ]] || return 1
      count=$((count+1))
      local target="/var/cache/apt/archives/$file" tmp
      if [[ -f "$target" ]] && [[ "$(stat -c %s "$target")" == "$size" ]] && printf '%s  %s\n' "${hash#SHA256:}" "$target" | sha256sum -c - >/dev/null; then continue; fi
      tmp="$(mktemp -d /var/cache/apt/archives/partial/hex-pool.XXXXXX)" || return 1
      chmod 755 "$tmp"
      local mirror ok=0
      for mirror in https://archive.ubuntu.com/ubuntu https://security.ubuntu.com/ubuntu; do
        if /usr/lib/apt/apt-helper "${APT_OPTS[@]}" download-file "$mirror/$relative" "$tmp/package.deb" "$hash" &&
            [[ "$(stat -c %s "$tmp/package.deb")" == "$size" ]] &&
            printf '%s  %s\n' "${hash#SHA256:}" "$tmp/package.deb" | sha256sum -c -; then
          mv -f "$tmp/package.deb" "$target"; ok=1; break
        fi
        rm -f "$tmp/package.deb"
      done
      rm -rf -- "$tmp"
      (( ok )) || return 1
    done <<< "$plan"
    (( count )) || return 1
  fi
  apt-get "${APT_OPTS[@]}" --no-download install -y --no-install-recommends "$@"
}
installed_inventory() {
  dpkg-query -W -f='${binary:Package}=${Version}\n' | LC_ALL=C sort
}
