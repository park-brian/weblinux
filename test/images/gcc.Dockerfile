# gcc, g++ and make on Alpine, for the page. Left out is what they need only
# for link-time optimization, plugins and sanitizers.
FROM alpine:3.21
RUN apk add --no-cache build-base \
 && rm -rf /usr/bin/lto-dump /usr/bin/*-lto-dump /usr/libexec/gcc/*/*/lto1 /usr/lib/gcc/*/*/plugin /usr/lib/lib[altu]*san*
