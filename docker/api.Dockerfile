# Taskpilot hub API. It has no npm dependencies, so the image is Node plus the server code.
FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY shared ./shared
COPY server ./server

# Data lives in a volume mounted at /app/data. Create it owned by the non-root user so a
# fresh named volume inherits that ownership.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

ENV NODE_ENV=production PORT=4321 HOST=0.0.0.0
EXPOSE 4321

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4321/api/me').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
