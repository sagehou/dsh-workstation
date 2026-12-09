FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS node

FROM mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5 AS probe
WORKDIR /m0
RUN npm install --ignore-scripts --no-audit --no-fund --save-exact playwright@1.65.2
COPY probe.mjs exclusive.mjs /m0/
USER pwuser

FROM probe AS sidebar
USER root
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN npm install -g --ignore-scripts --no-audit --no-fund pnpm@11.29.0
COPY sidebar /m0/sidebar
USER pwuser
