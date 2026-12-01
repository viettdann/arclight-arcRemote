# syntax=docker/dockerfile:1

ARG BUN_IMAGE=oven/bun:1.4.5

FROM scratch AS repo-source
ARG ARCREMOTE_REPO_URL
ARG ARCREMOTE_REF=develop
ADD --keep-git-dir=true ${ARCREMOTE_REPO_URL}#${ARCREMOTE_REF} /

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
# The bracket glob lets a ref older than bunfig.toml build without it.
COPY --from=repo-source /package.json /bun.lock /bunfig.tom[l] ./
COPY --from=repo-source /shared/package.json shared/
COPY --from=repo-source /arcremote/package.json arcremote/
COPY --from=repo-source /server/package.json server/
COPY --from=repo-source /client/package.json client/
RUN bun install --frozen-lockfile

FROM deps AS build
COPY --from=repo-source --exclude=.git / /app
RUN bun run build

FROM ${BUN_IMAGE} AS arcremote-git
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

FROM arcremote-git AS arcremote-stable-tag
ARG ARCREMOTE_REPO_URL
ARG ARCREMOTE_REF=develop
# Cache key only: reruns the tag lookup when the ref moves.
COPY --from=repo-source /.git/HEAD /tmp/ref-head
RUN set -eu; \
    case "${ARCREMOTE_REF}" in \
      arcremote-v*) tag="${ARCREMOTE_REF}" ;; \
      *) tag=$(git ls-remote --tags --refs "${ARCREMOTE_REPO_URL}" 'arcremote-v*' \
           | sed 's#.*refs/tags/##' | grep -E '^arcremote-v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n 1) ;; \
    esac; \
    [ -n "$tag" ] || { echo "arcremote-stable-tag: no arcremote-v* tag in ${ARCREMOTE_REPO_URL}" >&2; exit 1; }; \
    printf '%s' "$tag" > /arcremote-stable-tag

FROM scratch AS arcremote-stable-ref
COPY --from=arcremote-stable-tag /arcremote-stable-tag /

FROM arcremote-git AS arcremote-stable
ARG ARCREMOTE_REPO_URL
WORKDIR /src
COPY --from=arcremote-stable-ref /arcremote-stable-tag /tmp/arcremote-stable-tag
RUN set -eu; \
    git clone --quiet --depth 1 --branch "$(cat /tmp/arcremote-stable-tag)" "${ARCREMOTE_REPO_URL}" .
RUN bun install --frozen-lockfile && bun run release:arcremote

FROM ${BUN_IMAGE}-slim AS app
WORKDIR /app
ENV NODE_ENV=production
# The bracket glob lets a ref older than bunfig.toml build without it.
COPY --from=repo-source /package.json /bun.lock /bunfig.tom[l] ./
COPY --from=repo-source /shared/package.json shared/
COPY --from=repo-source /arcremote/package.json arcremote/
COPY --from=repo-source /server/package.json server/
COPY --from=repo-source /client/package.json client/
RUN bun install --frozen-lockfile --production --filter '@arcremote/server' --filter '@arcremote/shared'
COPY --from=repo-source /shared shared
COPY --from=repo-source /server server
COPY --from=build /app/client/dist client/dist
COPY --from=arcremote-stable /src/dist /app/releases
# A new named volume copies this owner.
RUN mkdir -p /app/data && chown bun:bun /app/data
USER bun
ENV ARCREMOTE_RELEASES_DIR=/app/releases \
    SERVER_HOST=0.0.0.0 \
    SERVER_PORT=3000 \
    SERVER_DATA_DIR=/app/data
EXPOSE 3000
CMD ["bun", "server/src/main.ts"]
