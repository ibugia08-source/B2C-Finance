# Worker privado de renderização DOCX→PDF do B2C Finance (Etapa 4).
# Reproduzível: imagem base por digest, apt preso a um snapshot datado do
# Debian e LibreOffice OFICIAL da The Document Foundation conferido por sha256.
# Mesmo motor (26.2.6) usado na homologação local.
FROM node:22.23.3-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392 AS node-runtime
FROM debian:bookworm-20260918-slim@sha256:3783cc01769c7b2b1b83a5c5ad96c815348e28ed7da68e2e3687004faa906251

ARG TARGETARCH
ARG LO_VERSION=26.2.6
ARG LO_SHA256_AMD64=fd0e8f8f2408dd2e5b90286e60f3f97cf566ba441cd48cfc5bcc68067303e0bc
ARG LO_SHA256_ARM64=f8e8b1d30abde0d530d727ce1b26909ccbedc3d76bcf75d93b3dd5fcd5b8d278
ARG DEBIAN_SNAPSHOT=20260918T000000Z

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s bookworm main\ndeb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/%s bookworm-security main\n' "$DEBIAN_SNAPSHOT" "$DEBIAN_SNAPSHOT" > /etc/apt/sources.list \
 && rm -f /etc/apt/sources.list.d/* \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl poppler-utils fontconfig \
      libxinerama1 libdbus-1-3 libcups2 libsm6 libice6 libx11-xcb1 libxrender1 libnss3 libgl1 libglib2.0-0 \
      fonts-liberation2 fonts-crosextra-carlito fonts-crosextra-caladea fonts-dejavu-core fonts-noto-core \
 && case "$TARGETARCH" in \
      arm64) LO_ARCH=aarch64; LO_DIR=aarch64; LO_SHA=$LO_SHA256_ARM64 ;; \
      *)     LO_ARCH=x86-64;  LO_DIR=x86_64;  LO_SHA=$LO_SHA256_AMD64 ;; \
    esac \
 && curl -fsSL -o /tmp/lo.tgz "https://download.documentfoundation.org/libreoffice/stable/${LO_VERSION}/deb/${LO_DIR}/LibreOffice_${LO_VERSION}_Linux_${LO_ARCH}_deb.tar.gz" \
 && echo "${LO_SHA}  /tmp/lo.tgz" | sha256sum -c - \
 && mkdir /tmp/lo && tar -xzf /tmp/lo.tgz -C /tmp/lo --strip-components=1 \
 && dpkg -i /tmp/lo/DEBS/*.deb \
 && ln -s /opt/libreoffice*/program/soffice /usr/local/bin/soffice \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /tmp/lo /tmp/lo.tgz /var/lib/apt/lists/*

# Fontes da identidade B2C (arquivos .ttf/.otf licenciados) — ver fonts/LEIA-ME.md.
COPY fonts/ /usr/local/share/fonts/b2c/
RUN fc-cache -f && fc-list : family | sort > /etc/b2c-fonts.txt

# O nodejs do Debian bookworm é 18; o worker exige Node >=20.
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
RUN useradd --system --uid 10001 --home /srv render \
 && mkdir -p /spool/in /spool/work /spool/out /data/jobs \
 && chown -R 10001:10001 /spool /data
WORKDIR /srv/app
COPY package.json ./
COPY src ./src
USER render
ENV SOFFICE_PATH=/usr/local/bin/soffice RENDER_SANDBOX=none NODE_ENV=production
EXPOSE 8787
CMD ["node", "src/server.mjs"]
