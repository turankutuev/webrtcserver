FROM node:22-alpine

# openssl creates the self-signed HTTPS certificate on first start.
RUN apk add --no-cache openssl

WORKDIR /app
COPY package.json server.js ./
COPY public ./public

ENV NODE_ENV=production \
    PORT=8080 \
    HTTPS_PORT=8443 \
    DATA_DIR=/data

RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node

EXPOSE 8080 8443

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/status" >/dev/null || exit 1

CMD ["node", "server.js"]
