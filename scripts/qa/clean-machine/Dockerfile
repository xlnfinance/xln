# An empty Linux computer with Bun, and a browser beside it for the person.
FROM node:22-bookworm
RUN npm install -g bun@1.4.3 && mkdir /tools && cd /tools && npm install playwright@1.60.0 \
  && PLAYWRIGHT_BROWSERS_PATH=/tools/browsers npx playwright install --with-deps --only-shell chromium
ENV PLAYWRIGHT_BROWSERS_PATH=/tools/browsers
COPY run.sh walk.mjs stand.mjs gate.mjs /tools/
USER node
WORKDIR /home/node
CMD ["bash", "/tools/run.sh"]
