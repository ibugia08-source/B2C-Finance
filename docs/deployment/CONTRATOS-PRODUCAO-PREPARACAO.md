# Contratos: preparação da produção — 29/10/2026

Código preparado localmente, sem ativar conta real, publicar, migrar ou apagar dados. A autorização final de publicação ainda é necessária. Não confundir testes com provedor simulado com validação de credenciais reais.

## Instalação e liberação de envios

O servidor escolhe `sandbox` fora de APP_ENV=production. A autorização do sandbox continua dependendo da identificação segura do ambiente existente. Um plano vindo do navegador não pode trocar a conta.

Produção exige APP_ENV=production e VERCEL_ENV=production, domínio exato https://finance.b2cgestao.com.br e banco/Storage conferidos. `B2C_PRODUCTION_SUPABASE_PROJECT_REF` seleciona um único projeto, que deve estar no inventário `B2C_PRODUCTION_SUPABASE_PROJECT_REFS`. As URLs de banco presentes devem apontar para esse projeto e banco postgres; o endpoint HTTPS do Storage deve corresponder. Homologação é recusada. Isso valida destinos, não prova permissões das credenciais nem políticas dos buckets; verificar essas permissões na preparação operacional.

Novos efeitos de envio exigem adicionalmente `CLICKSIGN_PRODUCTION_ENABLED=1` e `CLICKSIGN_INITIAL_INVITE=notify`. Por padrão não estão liberados. A mensagem e o botão do formulário simples identificam “Produção — convites reais”. A aprovação humana permanece vinculada à versão/PDF; o clique de envio autoriza os destinatários e mensagem do plano mostrado.

Suspender a flag de novos envios bloqueia POST/PATCH/DELETE genéricos, inclusive ativação e notificação. Consultas GET e o cancelamento específico de documento continuam possíveis na mesma instalação validada. Cancelar conserva a permissão própria, confirmação humana, reserva durável e conciliação; não existe parâmetro no navegador que permita escrever arbitrariamente com a flag desligada. Webhooks e coleta de contratos enviados permanecem necessários; não desligar a fila para suspender novos convites.

## Ordem de preparação — sem executar automaticamente

1. Conferir diff e testes da revisão exata; guardar exportação e preservar o histórico assinado, a aprovação, os artefatos e hashes.
2. Comparar a main real com a branch privada. Conferir migrações efetivamente aplicadas na produção e diferenças de schema em leitura. Não confiar apenas no marcador B2C_SKIP_DB_STEPS.
3. Se houver migrações pendentes, preparar backup verificável de banco **e objetos privados**, ensaio de restauração/migração e plano de reversão. Solicitar autorização específica antes de aplicar. Nunca bootstrap como consequência de build.
4. Conferir conta Clicksign real, permissão do token, webhook e URLs de downloads admitidas. Não usar o envelope sandbox assinado para ensaios reais. Manter envios bloqueados durante a preparação.
5. Conferir conexão do Forms oficial e OAuth para o domínio real; revisar a política pública com afirmações compatíveis com o que está operacional. Retenção e backup de 30 dias são metas aprovadas, não fatos já implementados. Não apagar registros para “cumprir” prazos sem análise e autorização.
6. A revisão preparada usa `node scripts/build-aplicacao-seguro.mjs` no vercel.json. O seletor aceita somente o par staging/projeto homologação ou production/projeto `prj_fFxUnTYhBGE3fvpsd87c2ChVmbRP`, e recusa financeiro contratual/novo Drive ligados. Encaminha para a entrada segura correspondente, sem fallback. Produção continua exigindo main e `B2C_PRODUCTION_VERCEL_PROJECT_ID` conferido no segundo estágio.
7. Somente após banco conferido, usar o marcador B2C_SKIP_DB_STEPS igual à última migração aplicada. O script seguro executa tokens, segredos e build:ci; não aplica migrações nem bootstrap. **npm run build usa o caminho legado, potencialmente com passos de banco; não é substituto do comando seguro.**
8. Apresentar ao responsável a revisão, destinos, migrações (se houver), configurações e plano de reversão. Publicar apenas após aprovação concreta. Conferir health production, login, armazenamento privado, Forms, preview/edição/aprovação e acompanhamento. O responsável confirma o envio real e assina; testes automatizados não fazem esses atos.

## Preservação e limites

Financeiro contratual e novo arquivamento automático no Drive continuam desligados; o financeiro existente fora dos contratos não muda. O contrato histórico assinado v5 não é reprocessado. Não criar envelopes ou convites para testar guardas de ambiente: a suíte usa respostas simuladas.

A meta de até dez minutos depende de um ensaio cronometrado do fluxo humano completo, com dados prontos e assinatura enviada por quem tem autorização. Tempos isolados de conversão não comprovam essa meta. O login da Hadcloud não é pré-requisito para corrigir/testar a aplicação; a localização e as garantias contratuais do servidor permanecem itens de inventário a confirmar.


## Conferência de 29/10/2026 — ainda sem publicação

O painel do projeto real e a main continuam em `13a2dbe68d9811d75317d038a5ec6ba0a44e41ce`. Consulta explícita READ ONLY confirmou 96 migrações aplicadas, nenhuma incompleta, última `20260929100000_messaging_identity_preferences`, sem ContractCase/ContractSignatureEnvelope. O agregado dos checksums das 96 migrações coincide com os arquivos da main (`70cf17a7add2ab5003fdb486b0abe4a9`); isso não substitui uma comparação completa de schema. Bucket `b2c-finance-files` privado, três objetos observados. O destino efetivo das variáveis de banco do deploy ainda exige conferência; o projeto foi identificado pelo vínculo do painel.

Ensaio local descartável: 107 migrações do zero e 96 → 107 sobre dados sintéticos, diff de schema vazio nos dois casos, status assinado legado e financeiro existente preservados. Não foi usado dump real de produção, nem aplicada migração remota. Há backfill dos modelos e ampliação de constraints; revisar e obter backup/restauração antes de aplicar no banco real.

A rota /privacidade e o link no login foram preparados localmente, com exceção pública somente GET/HEAD da rota exata. Demais rotas/actions permanecem protegidas. O texto declara limites reais da retenção e backups e continua dependente do aceite da publicação. Não inserir a URL no Google Cloud como se ela já estivesse disponível.

Workflows: `build-contracts-producao.mjs <pasta-local>` prepara quatro cópias inativas, com credenciais CONFIGURAR_*_PRODUCAO e destino exato. Não importar sobre os workflows da homologação. Os consumidores recusam resposta staging; a configuração continua enabled=false e os JSONs não contêm segredos. Configurar conta de serviço, credenciais, callback do conversor e C47 próprios da produção após autorização. Não copiar usuários, tokens, documentos ou aprovações do banco sandbox.

### Bloqueio encontrado no banco e correção local

A constraint ContractIntegrationConnection_provider_check só admitia GOOGLE e CLICKSIGN_SANDBOX. A revisão prepara `20261029043000_contract_clicksign_production_provider`, que amplia a lista com CLICKSIGN_PRODUCTION, em transação, sem alterar registros ou ativar envios. Não reescrever migrações antigas. O total preparado passa a 108, ou seja, **12 pendentes sobre a produção observada** e uma sobre a homologação atual. B2C_SKIP_DB_STEPS permanece inalterado nos serviços; o deploy desta revisão deve continuar bloqueado até aplicar/conferir a migração no destino autorizado. A migração foi aplicada somente no PostgreSQL local descartável.

A conexão real exige liberação explícita na aplicação; com a flag de novos envios desligada a tela ainda recusa conectar/rotacionar credenciais. Planejar essa configuração como segunda etapa autorizada, preservando a aprovação humana de cada documento e envio. Nenhum token real foi solicitado ou enviado por esta revisão.
