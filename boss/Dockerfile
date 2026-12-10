FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY telemetry.cjs server.cjs ./
USER node
EXPOSE 8080
CMD ["node", "--require", "./telemetry.cjs", "server.cjs"]
