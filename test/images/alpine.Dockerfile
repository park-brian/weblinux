# The Alpine image the distribution cases (test/distro.json) run from in CI.
FROM alpine:3.21
RUN apk add --no-cache python3 git perl curl
