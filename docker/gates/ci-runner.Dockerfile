# The Linux machine of the local CI run (docs/qa/local-ci.md): the Ubuntu release behind GitHub's
# `ubuntu-latest`, its unprivileged `runner` account with password-free sudo, the home and workspace
# paths of a hosted runner, and the exact Node.js pair CI installs. Everything else a job needs is
# installed by the job's own workflow steps, as on GitHub.
#
# The hosted image carries far more software. A job that relies on some of it fails here. A test that
# skips itself without its tool, such as the PowerShell parser tests, passes here unanswered. The
# reverse is worse: a tool GitHub's image lacks hides a missing install step, so none is added here
# that the hosted image does not have.
FROM ubuntu:26.04

ARG NODE_VERSION=26.13.1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bubblewrap \
        build-essential \
        ca-certificates \
        curl \
        file \
        git \
        iproute2 \
        jq \
        lsof \
        openssh-client \
        openssl \
        pkg-config \
        procps \
        python3 \
        rsync \
        sqlite3 \
        sudo \
        tzdata \
        unzip \
        wget \
        xz-utils \
        zip \
        zstd \
    && rm -rf /var/lib/apt/lists/*

# The uid of the hosted runner's account. The directories exist here so the named volumes mounted
# over the last three inherit its ownership.
RUN userdel --remove ubuntu 2>/dev/null || true; \
    useradd --create-home --uid 1001 --shell /bin/bash runner \
    && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner \
    && install -d -o runner -g runner \
        /home/runner/work /home/runner/work/Keiko /home/runner/work/Keiko/Keiko \
        /home/runner/work/_temp /home/runner/artifacts /home/runner/cache /home/runner/shared

# Node.js comes from the release archive, checked against the digest list of that release. As on a
# hosted runner it lies in the tool cache and belongs to the account, which jobs rely on.
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x64 ;; \
      arm64) arch=arm64 ;; \
      *) exit 1 ;; \
    esac; \
    release="https://nodejs.org/dist/v${NODE_VERSION}"; \
    archive="node-v${NODE_VERSION}-linux-${arch}.tar.xz"; \
    cd /tmp; \
    curl --proto '=https' --tlsv1.2 -fsSLO "${release}/${archive}"; \
    curl --proto '=https' --tlsv1.2 -fsSL "${release}/SHASUMS256.txt" -o SHASUMS256.txt; \
    grep " ${archive}\$" SHASUMS256.txt | sha256sum --check --strict; \
    home="/opt/hostedtoolcache/node/${NODE_VERSION}/${arch}"; \
    install -d "${home}"; \
    tar -xJf "${archive}" --strip-components=1 -C "${home}"; \
    ln -s "${home}" /opt/hostedtoolcache/node/current; \
    chown -R runner:runner /opt/hostedtoolcache; \
    rm -f "${archive}" SHASUMS256.txt

ENV PATH=/opt/hostedtoolcache/node/current/bin:$PATH
ENV LANG=C.UTF-8
USER runner
WORKDIR /home/runner/work/Keiko/Keiko
