# Caddy with the Cloudflare DNS plugin: certificates for addresses that only
# answer on the tailnet come by DNS challenge, since nothing on the internet
# can reach them for an HTTP one.
FROM caddy:2-builder AS builder
RUN xcaddy build --with github.com/caddy-dns/cloudflare

FROM caddy:2
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
