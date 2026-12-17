# Worker privado de renderização DOCX → PDF (Etapa 4)

Converte os DOCX das versões de contrato em PDF fora das funções da Vercel.
Usa o LibreOffice **26.2.6** oficial da The Document Foundation, sem nenhum
serviço público de conversão. Não tem dependências npm: precisa só de Node e
do motor.

## Protocolo

O protocolo é o "1", descrito em `src/lib/contract-render/protocol.ts` no Finance.

| Chamada | Quem | Autenticação |
|---|---|---|
| `POST /v1/jobs` `{protocolVersion, jobId, docxSha256, docxBase64}` | Finance → worker | `Bearer RENDER_WORKER_TOKEN` |
| `GET /v1/jobs/{jobId}` e `/result` | Finance → worker | idem |
| `POST FINANCE_CALLBACK_URL` `{protocolVersion, jobId, docxSha256, state}` | worker → Finance | HMAC-SHA256 do corpo (`X-B2C-Render-Signature: v1=…`, `X-B2C-Render-Timestamp`) |
| `GET /healthz` | operação | sem autenticação (só versão do motor e tamanho da fila) |

Regras do protocolo:
- **Idempotência:** o mesmo `jobId` com o mesmo hash devolve o mesmo job. O mesmo `jobId` com outro hash responde 409.
- **Destino do callback:** é sempre o que está configurado aqui; o pedido não escolhe para onde vai, o que evita SSRF.
- **Conteúdo do callback:** não leva o PDF. O Finance busca o resultado e confere jobId, hash do DOCX e hash do PDF.

## Limites e isolamento

- **DOCX** (`src/guard.mjs`), conferido de novo aqui:
  - até 15 MB e até 2000 partes;
  - parte expandida até 40 MB e total expandido até 120 MB;
  - taxa de compressão até 150;
  - sem ZIP64, sem DTD nem ENTITY;
  - sem macros, ActiveX, OLE, altChunk ou relação externa (hiperlink é permitido);
  - sem campos INCLUDE/LINK/DDE.
- **Conversão:**
  - perfil novo por job, com macros desligadas e links de referência não confiáveis bloqueados;
  - tempo máximo `RENDER_TIMEOUT_MS` (padrão 90 s), com SIGKILL no grupo de processos;
  - PDF de no máximo `MAX_PDF_BYTES`;
  - o corpo da requisição é limitado.
- **Rede bloqueada durante a conversão:**
  - **Docker:** dois contêineres. O `gateway` tem rede e só fala com o Finance. O `renderer` usa `network_mode: none`, lê de uma pasta compartilhada e roda o LibreOffice. Ambos têm sistema de arquivos só leitura, `cap_drop: ALL`, `no-new-privileges` e limites de memória e processos.
  - **macOS (dev e homologação local):** `RENDER_SANDBOX=macos` usa `sandbox-exec` para negar tráfego IP ao LibreOffice. Foi testado: o `curl` sob o mesmo perfil não sai.
- **Retenção:** resultados ficam em `DATA_DIR` por `RESULT_TTL_HOURS` (padrão 24 h). Os jobs retomam após reinício.

## Executar com Docker (recomendado)

```bash
cd workers/document-renderer
export RENDER_WORKER_TOKEN=...      # ≥ 32 caracteres, igual a CONTRACT_RENDER_TOKEN no Finance
export RENDER_CALLBACK_SECRET=...   # ≥ 32, igual a CONTRACT_RENDER_CALLBACK_SECRET
export FINANCE_CALLBACK_URL=https://<finance>/api/webhooks/document-render/<CONTRACT_RENDER_CALLBACK_ID>
docker compose up -d --build
curl -s localhost:8787/healthz
```

A porta é publicada só em 127.0.0.1. Para o Finance na Vercel alcançar o
worker, coloque na frente um proxy HTTPS privado (VPN, túnel autenticado ou
rede privada). Não exponha o worker sem TLS.

Sobre a imagem:
- é reproduzível: base `debian:bookworm-20260918-slim` fixada por digest e apt preso ao snapshot `20260918T000000Z`;
- usa Node 22.23.3 da imagem oficial, também fixada por digest (o pacote `nodejs` do bookworm é 18 e não atende `engines.node >=20`);
- prepara os volumes `/spool` e `/data` com proprietário UID 10001 antes de iniciar como `render`;
- inclui `libglib2.0-0`, necessária para o carregador do LibreOffice (`libgio-2.0.so.0`);
- o LibreOffice vem do tarball oficial conferido por sha256, nas arquiteturas amd64 e arm64;
- as fontes incluídas são Liberation 2, Carlito, Caladea, DejaVu e Noto, mais o que estiver em `fonts/`.

**A imagem Docker não foi construída nesta máquina**, porque não há Docker
instalado. O caminho validado aqui foi o executor local no macOS, descrito abaixo.

O ensaio remoto no Easypanel de homologação em 17/10/2026 construiu a imagem e
converteu uma fixture de quatro páginas como UID 10001, sem rede e sem fontes
ausentes. A conexão ao Finance ainda está pendente. Ver
`docs/contracts/ETAPA-9B2-WORKER.md` na raiz do repositório.

## Executar localmente (macOS)

```bash
SOFFICE_PATH=/caminho/LibreOffice.app/Contents/MacOS/soffice RENDER_SANDBOX=macos \
RENDER_WORKER_TOKEN=... RENDER_CALLBACK_SECRET=... \
FINANCE_CALLBACK_URL=http://localhost:3100/api/webhooks/document-render/<id> \
node src/server.mjs
# Um arquivo só, para homologação visual:
SOFFICE_PATH=... node src/cli.mjs entrada.docx saida.pdf
```

`RENDER_ENGINE=fake` com `RENDER_ALLOW_FAKE=1` gera um PDF fixo, só para
testes de protocolo. O Finance de produção recusa resultados com motor `fake`.

## Previews e fontes

- **Previews:** no Docker, uma imagem por página até a 20ª, com `pdftoppm` a 60 dpi. Sem poppler, só a 1ª página, gerada pelo próprio LibreOffice.
- **Fontes:** a conferência compara as fontes declaradas no DOCX com as instaladas. Linux usa `fc-list` e o resultado é exato; macOS usa os nomes de arquivo e o resultado é aproximado.
- **Fonte ausente é substituída em silêncio pelo LibreOffice.** O job registra `fonts.missing`, e o Finance mostra o aviso.
- Fidelidade visual só se declara depois de conferir o PDF.

## Retorno e acompanhamento da prévia (27/10/2026)

O callback aguarda até 60 s pela coleta no Finance, fora da vaga de conversão.
Coleta transitória devolve 503, para repetir o mesmo retorno HMAC; sucesso e
repetição já gravada devolvem 200. A agenda continua como recuperação adicional.
A tela também pode avançar uma conversão já solicitada: a mesma tarefa e lease,
sem editor/Clicksign, sem execução após responder e sem regenerar PDF congelado.
Uploads PNG têm concorrência limitada a quatro e os metadados entram em lote,
com auditoria na transação local de 15 s (o timeout global não muda).

`GET /v1/fonts`, autenticado com o token existente, informa as substituições de
Arial/Calibri/Noto Sans Symbols, sem instalar fontes ou aceitar nomes arbitrários.
Famílias de nome parecido não contam como a original. Liberation Sans e Carlito
são alternativas métricas; isso não comprova fonte original nem layout idêntico ao
Word. Fontes originais precisam estar no ambiente com direitos de uso apropriados.
O Finance não altera o DOCX do modelo para esconder a substituição.
