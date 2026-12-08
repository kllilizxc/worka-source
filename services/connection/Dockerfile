FROM golang:1.27.1-alpine AS build
WORKDIR /build
RUN apk add --no-cache python3
COPY go.mod go.sum ./
RUN go mod download
COPY build-relay.py carrier_overlay.py ./
COPY carrier-overlay ./carrier-overlay
COPY relay-overlay ./relay-overlay
RUN CGO_ENABLED=0 python3 build-relay.py --output /out/worka-relay

FROM alpine:3.24
RUN apk add --no-cache ca-certificates && adduser -D -u 10001 relay && mkdir /data && chown relay /data
USER relay
COPY --from=build /out/worka-relay /usr/local/bin/worka-relay
COPY --from=build /out/worka-relay.provenance.json /usr/local/share/worka-relay.provenance.json
COPY relay-overlay/LICENSE /usr/local/share/licenses/worka-relay/LICENSE
ENV TUNWG_RUN_SERVER=true TUNWG_PATH=/data
VOLUME /data
EXPOSE 80/tcp 443/tcp 443/udp
ENTRYPOINT ["worka-relay", "--json", "--log_level=4"]
