# Build only with a reviewed immutable Ubuntu base digest and package snapshot.
# No mutable default image or implicit package version is accepted.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
ARG BASE_IMAGE
ARG APT_SNAPSHOT
ARG PACKAGE_LOCK
ARG PACKAGE_CLOSURE_SHA256
COPY tools/ci/toolchains/install.sh /tmp/install-hex-toolchain.sh
RUN printf '%s\n' "$BASE_IMAGE" | grep -Eq '@sha256:[a-f0-9]{64}
    /bin/bash /tmp/install-hex-toolchain.sh "$APT_SNAPSHOT" "$PACKAGE_LOCK" "$PACKAGE_CLOSURE_SHA256" && \
    rm /tmp/install-hex-toolchain.sh
 && test -n "$APT_SNAPSHOT" && test -n "$PACKAGE_LOCK" && \
    /bin/bash /tmp/install-hex-toolchain.sh "$APT_SNAPSHOT" "$PACKAGE_LOCK" && \
    rm /tmp/install-hex-toolchain.sh
