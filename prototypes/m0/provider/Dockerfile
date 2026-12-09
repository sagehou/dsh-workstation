FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /m0
RUN npm install --ignore-scripts --no-audit --no-fund --save-exact playwright@1.65.2 @modelcontextprotocol/sdk@1.32.2 zod@4.6.7 \
 && install -d -o node -g node /state
USER node
