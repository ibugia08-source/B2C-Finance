# Etapa 9B.2 — conversor de documentos no Easypanel

Preparação e ensaio iniciados em 17/10/2026, exclusivamente em homologação.
Esta etapa não conclui a matriz C01–C48.

## Destino e separação

- Servidor informado pelo responsável: `177.39.18.206`.
- Easypanel observado: `2.35.0`, com Compose disponível.
- Projeto criado: `b2c-contratos-homolog`.
- Serviço criado: `document-renderer`.
- Painel HTTPS disponível: `https://axdsds.easypanel.host/`.
- Host proposto do gateway: `b2c-contratos-homolog-document-renderer.axdsds.easypanel.host`.
- Os dois nomes acima e `n8n.b2cgestao.com.br` resolvem para o IP informado.
- O projeto `b2c_gestao`, o n8n, os serviços de social selling e o projeto
  `proxy` não foram alterados.

A leitura inicial mostrou 2 núcleos, 3,8 GB de RAM (1,4 GB ocupados) e
95,8 GB de disco (38,8 GB ocupados). É uma fotografia do momento, não um
teste de capacidade do servidor.

## Implantação preparada

O pacote contém apenas `package.json`, `src/*.mjs` e `fonts/` do worker,
sem `.env`, credenciais, Git ou arquivos de clientes. O Dockerfile inline
reconstitui esse pacote no build, dispensando push do repositório.
Manifesto e hashes identificam a fonte efetivamente enviada.

Configuração final preparada:

| Serviço | Função | Limite |
|---|---|---|
| gateway | API autenticada, fila e callback do Finance | 256 MB, 0,25 CPU |
| renderer | LibreOffice sem rede, mesmo UID, spool compartilhado | 1.536 MB, 1 CPU, um documento por vez |

Ambos têm sistema de arquivos somente leitura, sem capacidades Linux,
`no-new-privileges` e UID não administrador. `/spool` e `/data` persistem em
volumes próprios. Nenhuma porta do host é publicada pelo Compose final;
o proxy deverá encaminhar HTTPS somente ao gateway na porta interna 8787.

## Correções necessárias encontradas na imagem original

1. Os diretórios dos volumes não eram preparados para o UID 10001. O
   Dockerfile passou a criá-los e atribuí-los ao usuário do worker.
2. O pacote `nodejs` do Debian bookworm é versão 18, enquanto o worker
   declara Node >=20. A imagem agora copia Node 22.23.3 oficial, fixado por
   digest, sem alterar as dependências do Finance.
3. O primeiro ensaio real de conversão mostrou erro do carregador:
   `libgio-2.0.so.0` ausente. Incluído `libglib2.0-0`, sem afrouxar o
   isolamento do contêiner.

O primeiro empacotamento inline teve um erro de sintaxe introduzido na
preparação e foi corrigido. Os blocos shell foram conferidos com `sh -n`.
Os builds e diagnósticos anteriores foram preservados como evidência.

## Testes e estado atual

- Testes locais de modelos e protocolo: 20 passaram; dois ensaios com o
  LibreOffice real no macOS não foram executados com sucesso nesta sessão
  e ficaram fora da repetição. A primeira rodada também encontrou bloqueio
  de escrita do ambiente nos uploads de teste, corrigido antes da repetição.
- Imagem anterior ao ajuste de GLib construída com sucesso no servidor;
  o ensaio real identificou a biblioteca ausente.
- Nova imagem com GLib construída e ensaio real aprovado às 23:08 de
  17/10/2026 (build final concluído às 02:08:32 UTC de 18/10).
- Imagem local no servidor: `b2c-render-homolog:c98536e399c49187`;
  ID `sha256:93d26949d1390b20425e24b06741964258f96ea0e923c5ba3f83674f51c4e7ba`.
- Execução real: LibreOffice 26.2.6.3, Node 22.23.3, UID 10001, PDF de quatro
  páginas, fontes Liberation Sans/Serif presentes, previews com pdftoppm,
  nenhuma limitação reportada. Escrita nos volumes conferida e tentativa de
  acesso à rede recusada.
- Hash do PDF sintético do ensaio:
  `87fb5a79e2b08b6419c7539bb55cb3076c08545afff3dc29a8d51fba7387ed67`.
- O Compose usado no ensaio contém somente `image-check`, sem API,
  credenciais, portas publicadas ou rede durante a execução. Usa uma
  fixture contratual sintética e verifica PDF, páginas, UID, volumes e rede.
- O gateway e o loop do renderer ainda não foram conectados ao Finance.
- Após o ensaio, a fonte final de gateway e renderer foi salva e comparada
  integralmente com o pacote preparado, sem implantação. A ausência das
  variáveis de autenticação ainda impede iniciar essa fonte final.

O ensaio de quatro páginas confirma a conversão da fixture; não confirma a
fidelidade visual dos modelos reais da B2C nem o callback e o arquivamento do
Finance. Estes continuam nos próximos passos.

## Conexão HTTPS autorizada e configurada

Em 17/10/2026, após login HTTPS, o responsável autorizou expressamente a
criação das chaves e a conexão do conversor à homologação. Foram geradas
duas chaves diferentes e um ID opaco, sem exibição de valores. O arquivo
local protegido manteve permissão 600.

- As três variáveis do serviço foram salvas pelo painel HTTPS, com criação
  do `.env` de interpolação. Nenhuma chave entrou no Dockerfile ou imagem.
- A configuração final gateway/renderer foi implantada. O domínio HTTPS
  encaminha somente para `gateway:8787`; renderer continua sem rede.
- `/healthz`: HTTP 200, executor spool e LibreOffice 26.2.6.3.
- Rota de job: sem token e com token inválido retornam 401; token correto
  retorna 404 para ID sintético inexistente, demonstrando autenticação.
- Houve 502 durante a aplicação inicial do domínio. A API interna e o
  alias DNS foram conferidos; após a reaplicação e propagação do proxy,
  o HTTPS respondeu 200. Nenhuma proteção foi relaxada.
- As quatro variáveis `CONTRACT_RENDER_*` foram cadastradas apenas no
  ambiente Production do projeto Vercel `b2c-finance-homolog`, com as
  duas chaves marcadas como sensíveis. Nenhum Git foi conectado.
- Pré-voo base/worker sem falhas: 106 migrações aplicadas, zero pendentes,
  bucket privado e um usuário. A fase worker ainda exige o teste funcional.

## Próximos passos de validação

1. Login HTTPS e autorização: concluídos. Não inserir chaves no painel HTTP.
2. Configurar `RENDER_WORKER_TOKEN` e `RENDER_CALLBACK_SECRET` no serviço;
   configurar seus correspondentes `CONTRACT_RENDER_*` somente na Vercel
   `b2c-finance-homolog`. Criar ID opaco para o callback e usar o host de
   homologação na URL de retorno.
3. Substituir a fonte temporária `image-check` pela configuração final de
   gateway e renderer, mapear HTTPS ao gateway e conferir a autenticação.
4. Publicar o Finance sem migrações e sem bootstrap, depois do pré-voo.
5. Gerar DOCX/PDF pelo dossiê sintético, conferir callback HMAC, hashes,
   fontes e páginas; revisar visualmente os modelos B2C anonimizados.

Somente as variáveis do conversor foram adicionadas à Vercel de homologação.
Nenhuma migração, bootstrap, workflow ou automação foi alterada nesta etapa.
Nenhum contrato foi enviado para assinatura.

## Referências

- [Easypanel: Compose](https://easypanel.io/docs/services/compose)
- [Docker: Dockerfile inline](https://docs.docker.com/reference/compose-file/build/#dockerfile_inline)
- [Debian: versão do pacote nodejs no bookworm](https://packages.debian.org/bookworm/nodejs)

## Falha identificada no ensaio pelo Finance

A preparação sintética local e, depois, a geração pela interface na Vercel
falharam com P2028 (`Transaction not found`), em consultas diferentes
próximas ao fim da gravação. Nenhum dossiê foi confirmado nessas tentativas.
A transação de `generateCaseDocument` usava o teto padrão de cinco segundos
do Prisma; o agregado exige várias consultas sequenciais no banco remoto.

Foi definido timeout de 30 segundos somente nessa transação, mantendo
arquivos e chamadas HTTP fora dela e sem alterar isolamento, schema ou
migrações. Um teste com `pg_sleep(5.2)` dentro da transação real passou e
conferiu versão, hash e três parcelas. A primeira versão do teste retornava
coluna SQL `void`; ela foi corrigida para retornar inteiro antes da validação.

A primeira publicação com as variáveis do worker ficou READY no deploy
`dpl_FNgcrmpNQCKA1PhJpik4QKjEDC93`, SHA `0cb5d9abf55bc32cc75fe280d5b03829887d7df1`.
O build confirmou publicação somente de código, sem migrações/bootstrap.
O endpoint de retorno do Finance recusou callback sem HMAC com HTTP 401.
A geração e o ciclo completo serão repetidos após publicar a correção.
