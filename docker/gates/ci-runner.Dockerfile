# The Linux machine of the local CI run (docs/qa/local-ci.md): the Ubuntu release behind GitHub's
# `ubuntu-latest`, its unprivileged `runner` account with password-free sudo, the home and workspace
# paths of a hosted runner, and the exact Node.js pair CI installs. Everything else a job needs is
# installed by the job's own workflow steps, as on GitHub.
#
# The hosted image carries far more software. A job that relies on some of it fails here, and a test
# that skips itself without its tool passes here unanswered, which is why PowerShell is installed. The
# reverse is worse: a tool GitHub's image lacks hides a missing install step, so none is added here
# that the hosted image does not have.
# ubuntu:26.04, by digest alone, so that a rebuild on another machine starts from the same system. The
# digest is the multi-arch index of the official image; take a newer one on purpose, with
# `docker buildx imagetools inspect ubuntu:26.04`.
FROM ubuntu@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd

# The uid is the one of the hosted runner's account. The directories exist here so the named volumes
# mounted over the last three inherit its ownership.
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
        libicu78 \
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
    && rm -rf /var/lib/apt/lists/* \
    && { userdel --remove ubuntu 2>/dev/null || true; } \
    && useradd --create-home --uid 1001 --shell /bin/bash runner \
    && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner \
    && install -d -o runner -g runner \
        /home/runner/work /home/runner/work/Keiko /home/runner/work/Keiko/Keiko \
        /home/runner/work/_temp /home/runner/artifacts /home/runner/cache /home/runner/shared

# Node.js comes from the release archive, checked against the digest list of that release. As on a
# hosted runner it lies in the tool cache and belongs to the account, which jobs rely on.
ARG NODE_VERSION=26.13.1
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

# Tests of the PowerShell scripts skip themselves without `pwsh`. The release is the one of GitHub's
# ubuntu-26.04 image, pinned by the digests of its release assets.
ARG POWERSHELL_VERSION=7.6.11
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x64; digest=8c0150127a24e1d2058b725d205fde9c64217934f9ff7bb1b5e14ccc68a2d798 ;; \
      arm64) arch=arm64; digest=92e565d57588b625d3f086b94101bc5b1250cc22d07f50b02b1f7313fee7ebb0 ;; \
      *) exit 1 ;; \
    esac; \
    release="https://github.com/PowerShell/PowerShell/releases/download/v${POWERSHELL_VERSION}"; \
    archive="powershell-${POWERSHELL_VERSION}-linux-${arch}.tar.gz"; \
    cd /tmp; \
    curl --proto '=https' --tlsv1.2 -fsSLO "${release}/${archive}"; \
    echo "${digest}  ${archive}" | sha256sum --check --strict; \
    home=/opt/microsoft/powershell/7; \
    install -d "${home}"; \
    tar -xzf "${archive}" -C "${home}"; \
    chmod 0755 "${home}/pwsh"; \
    ln -s "${home}/pwsh" /usr/bin/pwsh; \
    rm -f "${archive}"; \
    POWERSHELL_TELEMETRY_OPTOUT=1 pwsh -NoProfile -NonInteractive -Command '$PSVersionTable.PSVersion'

ENV POWERSHELL_TELEMETRY_OPTOUT=1
ENV PATH=/opt/hostedtoolcache/node/current/bin:$PATH
ENV LANG=C.UTF-8
USER runner
WORKDIR /home/runner/work/Keiko/Keiko
