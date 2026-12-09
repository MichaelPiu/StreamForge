# syntax=docker/dockerfile:1.7
# StreamForge — immagine multi-architettura (linux/amd64, linux/arm64).
#
# Strategia: tutto ciò che viene compilato (dashboard, overlay, bundle del server)
# è JavaScript/CSS indipendente dall'architettura, quindi lo stadio di build gira
# sull'architettura della macchina di build ($BUILDPLATFORM, niente emulazione
# QEMU). Le dipendenze di produzione sono solo JavaScript puro (nessun modulo
# nativo: SQLite e argon2id sono quelli integrati in Node), per cui la stessa
# cartella node_modules è valida su amd64 e arm64. Verificato nello Sprint 1:
# `find node_modules -name '*.node'` non trova nulla.
#
# Nessun segreto nell'immagine: password e chiavi vivono solo nel volume /data
# (master key in /data/keys, generata al primo avvio; .dockerignore esclude .env, chiavi e database).

# Immagine base bloccata per versione E digest (indice multi-arch: lo stesso digest vale per
# amd64 e arm64). Aggiornare entrambi insieme: docs/DEVELOPMENT.md, "Aggiornare Node".
ARG NODE_IMAGE=node:26.13.1-alpine3.24@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/overlay-runtime/package.json packages/overlay-runtime/
COPY apps/server/package.json apps/server/
COPY apps/dashboard/package.json apps/dashboard/
COPY apps/overlay/package.json apps/overlay/
COPY apps/streamdeck-plugin/package.json apps/streamdeck-plugin/
RUN npm ci --no-audit --no-fund
COPY . .
ARG VERSION=dev
RUN STREAMFORGE_VERSION=${VERSION} npm run build

# Dipendenze di produzione del solo server, dalla stessa lockfile (installazione riproducibile).
RUN mkdir -p /prod && cp package.json package-lock.json /prod/ \
 && for p in packages/shared packages/overlay-runtime apps/server apps/dashboard apps/overlay apps/streamdeck-plugin; do mkdir -p /prod/$p && cp $p/package.json /prod/$p/; done \
 && cd /prod && npm ci --omit=dev --workspace @streamforge/server --no-audit --no-fund --ignore-scripts \
 && rm -rf node_modules/@streamforge \
 # I caratteri dei template sono già inclusi nei bundle web (public/): non servono al server.
 && rm -rf node_modules/@fontsource node_modules/@fontsource-variable \
 && if [ -d node_modules/@elgato ]; then echo 'Dipendenze Elgato trovate nell immagine di produzione' >&2; exit 1; fi \
 && if find node_modules -name '*.node' | grep -q .; then echo 'Moduli nativi trovati: l immagine non sarebbe multi-arch' >&2; exit 1; fi

FROM ${NODE_IMAGE}
ARG VERSION=dev
LABEL org.opencontainers.image.title="StreamForge" \
      org.opencontainers.image.description="Self-hosted streaming automation & alert platform" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/MichaelPiu/StreamForge"

ENV NODE_ENV=production \
    PORT=3990 \
    DATA_DIR=/data \
    PUBLIC_DIR=/app/public \
    STREAMFORGE_VERSION=${VERSION}

WORKDIR /app
COPY --from=build /prod/node_modules ./node_modules
COPY --from=build /src/apps/server/dist/main.js /src/apps/server/dist/main.js.map ./
COPY --from=build /src/apps/server/dist/chunks ./chunks
# Sandbox degli script (runner autonomo con QuickJS e binario WASM): letta solo dal processo sandbox.
COPY --from=build /src/apps/server/dist/sandbox ./sandbox
COPY --from=build /src/apps/server/dist/public ./public
# Prove eseguibili dentro il container (anche su Umbrel, via SSH): docker exec -e SF_PASSWORD=… <container> node smoke.mjs
COPY --from=build /src/scripts/smoke.mjs /src/scripts/persistence-check.mjs ./
# Licenza e avvisi di terze parti distribuiti con l'immagine (i bundle web non contengono i file LICENSE originali).
COPY --from=build /src/LICENSE /src/THIRD_PARTY_NOTICES.md ./

# Utente non root uid/gid 1000 (lo stesso usato da Umbrel per i dati delle app).
RUN mkdir -p /data && chown node:node /data
USER node

EXPOSE 3990
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3990/healthz >/dev/null || exit 1

# --max-old-space-size: limite di sicurezza dell'heap (uso tipico < 40 MB).
CMD ["node", "--disable-warning=ExperimentalWarning", "--enable-source-maps", "--max-old-space-size=192", "--expose-gc", "main.js"]
