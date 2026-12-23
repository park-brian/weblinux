# rustc and cargo on Alpine, with the gcc they link with, for the page. The
# toolchain is run directly, without rustup. Left out are the documentation,
# rustdoc, Rust's own linker, and what gcc needs only for link-time
# optimization, plugins and sanitizers.
FROM rust:1-alpine AS rust
RUN mv /usr/local/rustup/toolchains/* /rust && cd /rust \
 && rm -rf share bin/rustdoc bin/rust-gdb* bin/rust-lldb lib/rustlib/*/bin/rust-lld lib/rustlib/*/bin/gcc-ld lib/rustlib/*/lib/*rt.*san.a \
 && rm -rf /usr/local/* /usr/bin/*lto-dump /usr/libexec/gcc/*/*/lto1 /usr/lib/gcc/*/*/plugin /usr/lib/lib[altu]*san* \
 && mv /rust/* /usr/local/ && rmdir /rust

FROM scratch
COPY --from=rust / /
CMD ["/bin/sh"]
