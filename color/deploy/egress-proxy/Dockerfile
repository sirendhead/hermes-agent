# Forward proxy that only tunnels HTTPS (CONNECT) to the hosts listed in allow.txt.
# Pin by digest before the first deploy (README, "Pin the images"): docker buildx imagetools inspect alpine:3.22
ARG ALPINE_IMAGE=alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
FROM ${ALPINE_IMAGE}
RUN apk add --no-cache tinyproxy && adduser -S -H -u 8888 egress
COPY tinyproxy.conf /etc/tinyproxy/tinyproxy.conf
USER egress
EXPOSE 8888
CMD ["tinyproxy", "-d", "-c", "/etc/tinyproxy/tinyproxy.conf"]
