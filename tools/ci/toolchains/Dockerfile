# Build only with a reviewed immutable Ubuntu base digest and package snapshot.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
ARG BASE_IMAGE
ARG APT_SNAPSHOT
ARG PACKAGE_LOCK
ARG PACKAGE_CLOSURE_SHA256
ARG APT_CA_SHA256
COPY tools/ci/toolchains/install.sh tools/ci/toolchains/snapshot-apt.sh /tmp/
COPY tools/ci/toolchains/apt-ca.pem /tmp/hex-apt-ca.pem
RUN printf '%s\n' "$BASE_IMAGE" | grep -Eq '^[^[:space:]@]+@sha256:[a-f0-9]{64}$' && \
    test -n "$APT_SNAPSHOT" && test -n "$PACKAGE_LOCK" && \
    printf '%s  %s\n' "$APT_CA_SHA256" /tmp/hex-apt-ca.pem | sha256sum -c - && \
    /bin/bash /tmp/install.sh "$APT_SNAPSHOT" "$PACKAGE_LOCK" "$PACKAGE_CLOSURE_SHA256" && \
    rm /tmp/install.sh /tmp/snapshot-apt.sh /tmp/hex-apt-ca.pem
