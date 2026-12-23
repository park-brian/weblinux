# Java on Alpine, for the page: java, javac, jar and jshell, linked with the
# modules of Java SE and what those tools need. Code Java compiles is new to
# the page, which has to translate it: only what runs often is compiled, by
# the quicker of the two compilers. The classes the tools load at start are
# shared ready to use, not only Java's own.
FROM eclipse-temurin:21-jdk-alpine AS java
RUN jlink --add-modules java.se,jdk.compiler,jdk.jartool,jdk.jshell,jdk.httpserver,jdk.unsupported,jdk.crypto.ec,jdk.zipfs \
    --strip-java-debug-attributes --no-header-files --no-man-pages \
    --add-options="-XX:+UseSerialGC -XX:TieredStopAtLevel=1 -XX:CompileThresholdScaling=20" --output /usr/local/java \
 && cd /tmp && export PATH=/usr/local/java/bin:$PATH \
 && echo 'class A { public static void main(String[] a) { var m = new java.util.TreeMap<String, Integer>(); m.put("a", 1); m.forEach((k, n) -> System.out.println(k + n)); } }' > A.java \
 && javac -J-XX:DumpLoadedClassList=1 A.java \
 && java -XX:DumpLoadedClassList=2 A \
 && java -XX:DumpLoadedClassList=3 A.java \
 && echo '6 * 7' | jshell -J-XX:DumpLoadedClassList=4 -R-XX:DumpLoadedClassList=5 -s - \
 && grep -hv -e '^#' -e source: 1 2 3 4 5 | sed 's/ id: .*//' | sort -u > all \
 && java -Xshare:dump -XX:SharedClassListFile=all

FROM alpine:3.21
COPY --from=java /usr/local/java /usr/local/java
RUN ln -s /usr/local/java/bin/* /usr/local/bin/
