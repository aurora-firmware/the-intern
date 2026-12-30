FROM debian:bookworm

# libatomic1 is the one library the bundle's Node.js needs that Debian doesn't always have (docs/manual/installing.md).

ENV container=docker
RUN apt-get update \
    && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session curl ca-certificates sudo \
        libatomic1 \
    && rm -rf /var/lib/apt/lists/*

# A privileged container sees the host's consoles. A login prompt there fails when another container holds the same
# one, and systemd then ends up "degraded" instead of "running".
RUN systemctl mask getty.target

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
