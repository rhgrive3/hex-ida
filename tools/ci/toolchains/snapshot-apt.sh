#!/usr/bin/env bash
# Shared by the lock resolver and the locked image build.
# APT can say "not signed" when the same suite's InRelease was never
# downloaded. Never accept that diagnostic for an unrelated suite.
transient_snapshot_failure() {
  local snapshot="$1" log="$2"
  awk -v snap="$snapshot" '
    BEGIN { origin="https://snapshot.ubuntu.com/ubuntu/" snap }
    /NO_PUBKEY|BADSIG|EXPKEYSIG|Hash Sum mismatch|checksum mismatch|signature verification|GPG error|invalid signature|unauthenticated/ { bad=1 }
    /Failed to fetch / {
      line=$0; sub(/^.*Failed to fetch /,"",line); split(line,f,/[[:space:]]+/)
      if(index(f[1],origin "/") != 1 || f[2] !~ /^50[0234]$/) { bad=1; next }
      count++
      if(f[1] ~ /\/dists\/[^/]+\/InRelease$/) {
        suite=f[1]; sub(/^.*\/dists\//,"",suite); sub(/\/InRelease$/,"",suite)
        failed[suite]=1
      }
    }
    /not signed/ {
      line=$0; sub(/^.*repository \047/,"",line); sub(/\047.*$/,"",line)
      split(line,r,/[[:space:]]+/)
      if(r[1]!=origin || r[2] !~ /^noble(-updates|-security)?$/ || r[3]!="InRelease") bad=1
      else unsigned[r[2]]=1
    }
    END {
      for (s in unsigned) if(!failed[s]) bad=1
      exit !(count>0 && !bad)
    }
  ' "$log"
}
configure_snapshot() {
  local snapshot="$1" ca="$2"
  [[ "$snapshot" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || return 1
  [[ -s "$ca" && -f /usr/share/keyrings/ubuntu-archive-keyring.gpg ]] || return 1
  export DEBIAN_FRONTEND=noninteractive
  rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list || return 1
  rm -rf /var/lib/apt/lists/* || return 1
  for suite in noble noble-updates noble-security; do
    printf 'deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg check-valid-until=no] https://snapshot.ubuntu.com/ubuntu/%s %s main universe\n' "$snapshot" "$suite"
  done > /etc/apt/sources.list || return 1
  APT_OPTS=(-o "Acquire::https::CaInfo=$ca" -o Acquire::https::Pipeline-Depth=0 -o Acquire::http::Pipeline-Depth=0 -o Acquire::Retries=5 -o Acquire::https::Timeout=60 -o APT::Keep-Downloaded-Packages=true)
  local log rc=0
  log="$(mktemp)" || return 1
  apt-get "${APT_OPTS[@]}" -o APT::Update::Error-Mode=any update >"$log" 2>&1 || rc=$?
  cat "$log"
  if (( rc != 0 )); then
    rc=1
    if transient_snapshot_failure "$snapshot" "$log"; then rc=75; fi
  fi
  rm -f "$log"
  return "$rc"
}

# Signed snapshot indexes remain the only source of versions and hashes.
# On a pool-object HTTP 5xx, recover the exact bytes from official Ubuntu
# archive transport; do not substitute a newer version or change indexes.
# Isolate transport from verification; the production caller supplies the
# normal APT archive directory. The function's tests use a private directory.
snapshot_download_package() {
  local url="$1" dest="$2" hash="$3"
  chown _apt:root "$(dirname "$dest")" || return 1
  /usr/lib/apt/apt-helper "${APT_OPTS[@]}" download-file "$url" "$dest" "$hash"
}

mirror_unavailable() {
  local url="$1" log="$2"
  awk -v url="$url" '
    /Failed to fetch / {
      n++; line=$0; sub(/^.*Failed to fetch /,"",line);
      split(line,f,/[[:space:]]+/);
      if(f[1]!=url || f[2] !~ /^(404|50[0234])$/) bad=1
    }
    /Hash Sum mismatch|checksum mismatch|NO_PUBKEY|BADSIG|EXPKEYSIG|GPG error|not signed|unauthenticated/ {bad=1}
    END {exit !(n>0&&!bad)}
  ' "$log"
}

# Return 75 only for a current transport failure, never for an install,
# closure, signature, checksum, or subsequent smoke-test failure.
install_snapshot_packages() {
  local snapshot="$1" archive="$2"; shift 2
  local log plan uri file size hash extra relative count=0
  local -a cache_opts=(-o "Dir::Cache::archives=$archive")
  [[ "$snapshot" =~ ^[0-9]{8}T[0-9]{6}Z$ && -d "$archive/partial" ]] || return 1
  log="$(mktemp)" || return 1
  if apt-get "${APT_OPTS[@]}" "${cache_opts[@]}" install -y --download-only --no-install-recommends "$@" >"$log" 2>&1; then
    cat "$log"; rm -f "$log"
  else
    cat "$log"
    if ! transient_snapshot_failure "$snapshot" "$log"; then rm -f "$log"; return 1; fi
    # Only package objects may be recovered from mirrors.
    if grep 'Failed to fetch ' "$log" | grep -qv "https://snapshot.ubuntu.com/ubuntu/$snapshot/pool/"; then rm -f "$log"; return 1; fi
    rm -f "$log"
    plan="$(apt-get "${APT_OPTS[@]}" "${cache_opts[@]}" -o Acquire::ForceHash=SHA256 --print-uris install -y --download-only --no-install-recommends "$@")" || return 1
    while read -r uri file size hash extra; do
      [[ "$uri" == \'* ]] || continue
      uri="${uri#\'}"; uri="${uri%\'}"
      [[ "$uri" == "https://snapshot.ubuntu.com/ubuntu/$snapshot/"* ]] || return 1
      relative="${uri#https://snapshot.ubuntu.com/ubuntu/$snapshot/}"
      [[ "$relative" =~ ^pool/[A-Za-z0-9_.+%~:/-]+$ && "$relative" != *..* &&
         "$file" =~ ^[A-Za-z0-9_.+%~:-]+\.deb$ && "$size" =~ ^[0-9]+$ &&
         "$hash" =~ ^SHA256:[a-fA-F0-9]{64}$ && -z "$extra" ]] || return 1
      count=$((count+1))
      local target="$archive/$file" tmp mirror ok=0
      if [[ -f "$target" ]] && [[ "$(stat -c %s "$target")" == "$size" ]] &&
          printf '%s  %s\n' "${hash#SHA256:}" "$target" | sha256sum -c - >/dev/null; then continue; fi
      tmp="$(mktemp -d "$archive/partial/hex-pool.XXXXXX")" || return 1
      chmod 755 "$tmp" || { rm -rf -- "$tmp"; return 1; }
      for mirror in https://archive.ubuntu.com/ubuntu https://security.ubuntu.com/ubuntu; do
        if snapshot_download_package "$mirror/$relative" "$tmp/package.deb" "$hash" >"$tmp/download.log" 2>&1; then
          cat "$tmp/download.log"
          if [[ "$(stat -c %s "$tmp/package.deb")" != "$size" ]] ||
             ! printf '%s  %s\n' "${hash#SHA256:}" "$tmp/package.deb" | sha256sum -c -; then
            rm -rf -- "$tmp"; return 1
          fi
          mv -f "$tmp/package.deb" "$target" || { rm -rf -- "$tmp"; return 1; }
          ok=1; break
        fi
        cat "$tmp/download.log"
        if ! mirror_unavailable "$mirror/$relative" "$tmp/download.log"; then rm -rf -- "$tmp"; return 1; fi
        rm -f "$tmp/package.deb"
      done
      rm -rf -- "$tmp"
      (( ok )) || return 75
    done <<< "$plan"
    (( count )) || return 1
  fi
  apt-get "${APT_OPTS[@]}" "${cache_opts[@]}" --no-download install -y --no-install-recommends "$@" || return 1
}
installed_inventory() {
  dpkg-query -W -f='${binary:Package}=${Version}\n' | LC_ALL=C sort
}
