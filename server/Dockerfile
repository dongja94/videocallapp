# node:sqlite(내장 SQLite) 사용을 위해 Node 24
FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY *.js ./
COPY public ./public
ENV PORT=8080 DB_FILE=/data/videocall.db NODE_NO_WARNINGS=1
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8080
USER node
CMD ["node", "index.js"]
