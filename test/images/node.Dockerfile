# Node and npm on Alpine, for the page. V8 reserves gigabytes of addresses
# around each WebAssembly memory unless told not to, more than a guest has,
# and Node's fetch parses HTTP with one. npm does not look for updates, as
# the page has no network without a relay.
FROM node:22-alpine
RUN rm -rf /opt/yarn* /usr/local/bin/yarn* /usr/local/include /usr/local/share/doc /usr/local/share/man \
    /usr/local/lib/node_modules/npm/docs /usr/local/lib/node_modules/npm/man \
 && echo 'export NODE_OPTIONS=--disable-wasm-trap-handler' > /etc/profile.d/node.sh \
 && npm config set --global update-notifier=false fund=false
ENV NODE_OPTIONS=--disable-wasm-trap-handler
