# Go with its standard library compiled, for the page: Go ships only the
# source, and the first build of any program would compile it (10 minutes in
# the page). It goes in the Go tree, not the build cache, which drops what
# has not been used for five days, and GODEBUG=installgoroot=all has it used
# from there. Left out is what building programs does
# not need: Go's own source and tests.
FROM golang:1.25-alpine AS go
RUN cd /usr/local/go \
 && GODEBUG=installgoroot=all go install std \
 && rm -rf api doc misc test src/cmd \
 && find src -name testdata -prune -exec rm -rf {} + \
 && find src -name '*_test.go' -delete

FROM alpine:3.21
COPY --from=go /usr/local/go /usr/local/go
RUN printf 'export PATH=$PATH:/usr/local/go/bin:/root/go/bin GOTOOLCHAIN=local GODEBUG=installgoroot=all\n' > /etc/profile.d/go.sh
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/go/bin GOTOOLCHAIN=local GODEBUG=installgoroot=all
