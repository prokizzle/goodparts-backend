FROM node:24-alpine
WORKDIR /relay
COPY index.mjs ./index.mjs
ENV NODE_ENV=production
USER node
EXPOSE 8080
CMD ["node", "/relay/index.mjs"]
