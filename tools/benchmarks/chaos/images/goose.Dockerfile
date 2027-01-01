# The Goose image of agents.json: the stub's image with Goose's release
# archive, checked against the digest GitHub publishes for it, and the Python
# its gate needs.
ARG BASE
FROM ${BASE}
RUN apk add --no-cache python3
ARG GOOSE_VERSION=1.64.0
RUN case "$(uname -m)" in \
      aarch64) arch=aarch64 sha=be89e888a0bdf0ec098246b33a3ba35acc5dc96b09b78f109340d1f1796e0775 ;; \
      x86_64) arch=x86_64 sha=b5e60faa5ba4a90d146ecd2dd49d10a4d87155a0ef87bf12e0069ddae095e5f2 ;; \
      *) echo "no Goose build for $(uname -m)" >&2; exit 1 ;; \
    esac \
    && mkdir /tmp/goose \
    && curl -fsSL -o /tmp/goose.tgz "https://github.com/aaif-goose/goose/releases/download/v${GOOSE_VERSION}/goose-${arch}-unknown-linux-musl.tar.gz" \
    && echo "${sha}  /tmp/goose.tgz" | sha256sum -c - \
    && tar -xzf /tmp/goose.tgz -C /tmp/goose \
    && install -m 0755 "$(find /tmp/goose -type f -name goose)" /usr/local/bin/goose \
    && rm -r /tmp/goose /tmp/goose.tgz
