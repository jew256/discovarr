FROM node:22-alpine
# Finishes the smaller copies that Jellyfin converts.
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public
RUN mkdir /data && chown node:node /data
USER node
ENV DATA_DIR=/data
VOLUME /data
EXPOSE 5056
CMD ["node", "server.js"]
