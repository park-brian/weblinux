# The Debian image the distribution cases (test/distro.json) run from in CI.
FROM debian:bookworm-slim
RUN apt-get update -q && apt-get install -y -q --no-install-recommends python3 git perl curl ca-certificates && rm -rf /var/lib/apt/lists/*
