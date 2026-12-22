# The Bitbucket pipe: stanchit, installed when the image is built so that nothing in the
# repository being audited can choose it, and the script that runs it in the clone. The image's
# tag is the stanchit release: build it with --build-arg VERSION=<release> and tag it the same.
FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb
ARG VERSION=0.31.1
RUN npm install --global "stanchit@${VERSION}" --registry=https://registry.npmjs.org/ \
      --ignore-scripts --no-audit --no-fund --no-update-notifier \
 && test "$(/usr/local/bin/stanchit --version)" = "${VERSION}" \
 && npm cache clean --force
COPY pipe.sh /pipe.sh
RUN chmod 0755 /pipe.sh
# Not root. stanchit, and every MCP server it starts, run as the image's `node` user (uid 1000),
# which owns nothing stanchit was installed into, so a server cannot rewrite the auditor that
# runs after it or anything else in the image.
USER node
ENV HOME=/home/node
ENTRYPOINT ["/pipe.sh"]
