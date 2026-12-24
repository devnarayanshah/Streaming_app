# syntax=docker/dockerfile:1

# MediaMTX's official 1.23 image is distroless (no shell, wget, or openssl),
# which is not enough for the lifecycle event shipper. Copy the same binary
# from the upstream image into Alpine and add only the hook tooling.
FROM bluenviron/mediamtx:1.23.0 AS mediamtx

FROM alpine:3.23 AS production
RUN apk add --no-cache ca-certificates openssl \
    && rm -rf /var/cache/apk/* \
    && mkdir -p /hls

COPY --from=mediamtx /mediamtx /usr/local/bin/mediamtx
COPY --chmod=755 ship-event.sh /usr/local/bin/ship-event.sh
COPY --chmod=644 mediamtx.yml /mediamtx.yml

EXPOSE 1935 8554 8888 8890/udp 9997 9998
ENTRYPOINT ["/usr/local/bin/mediamtx"]
CMD ["/mediamtx.yml"]
