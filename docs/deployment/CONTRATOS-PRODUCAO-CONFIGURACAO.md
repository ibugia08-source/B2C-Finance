# Configuração de produção — plano sem segredos, ainda não executado

Destinos conferidos em 29/10/2026:

- Aplicação: https://finance.b2cgestao.com.br, Vercel `b2c-finance`, projeto `prj_fFxUnTYhBGE3fvpsd87c2ChVmbRP`, equipe `israel-bugia`.
- Código público atual: `ibugia08-source/B2C-Finance`, main `13a2dbe68d9811d75317d038a5ec6ba0a44e41ce`. Não enviar toda a pasta de recuperação ou relatórios privados ao repositório público.
- Banco vinculado no painel: Supabase `vnyfbcfunwlhkwddyimy`, B2C-FINANCE, São Paulo. Conferência READ ONLY: 96 migrações, nenhuma incompleta; bucket b2c-finance-files privado, três objetos. Validar URLs efetivas do deploy antes de operar o banco.
- Homologação permanece no projeto `prj_zl2SU4OrsNrAlxbw81f06PGZmWl6`, banco `njhgeytzbobirubzpaaa`. Nunca copiar dados, tokens ou aprovações desse banco para produção.

## 1. Antes da implantação — preparar e pedir aprovação

A fonte preparada tem 108 migrações. As 12 pendentes estão listadas no relatório; a última (`20261029043000_contract_clicksign_production_provider`) amplia a constraint de conexões para admitir produção. Não modifica dados e não ativa o provedor. O schema também contém tabelas financeiras históricas por compatibilidade; isso não habilita a integração financeira.

Obter e conferir backup de banco e dos objetos privados, ensaiar restauração e migração numa cópia descartável, comparar contagens/conteúdo e preparar reversão. O ensaio sintético local que passou não é ensaio com o backup real. Não retirar dados da produção para publicar na homologação. O destino do backup deve ter acesso restrito e ficar fora do Git.

A migração do schema e a publicação de código serão passos separados. Não executar bootstrap, seeds de teste, db push, reset ou limpeza de sistema. Revisar o diff completo contra a main: além do módulo, há bibliotecas de segurança, Next/React e navegação compartilhadas. Usar o manifesto da revisão aprovada.

## 2. Variáveis — somente depois da conferência e aprovação

Os nomes abaixo são configuração proposta, **não valores já aplicados**. Não enviar segredos no chat ou commitá-los.

| Nome | Preparação |
|---|---|
| APP_ENV | production |
| NEXT_PUBLIC_APP_URL / APP_URL | https://finance.b2cgestao.com.br |
| B2C_PRODUCTION_VERCEL_PROJECT_ID | prj_fFxUnTYhBGE3fvpsd87c2ChVmbRP |
| B2C_PRODUCTION_SUPABASE_PROJECT_REF | vnyfbcfunwlhkwddyimy, após conferir URLs efetivas |
| B2C_PRODUCTION_SUPABASE_PROJECT_REFS | inventário deve incluir esse projeto, separado do banco de homologação |
| B2C_SKIP_DB_STEPS | 20261029043000_contract_clicksign_production_provider **somente após a migração aplicada e conferida** |
| CONTRACT_FINANCE_INTEGRATION_ENABLED | false |
| CONTRACT_DRIVE_ARCHIVE_ENABLED | false |
| CLICKSIGN_PRODUCTION_ENABLED | 0 na primeira publicação; liberação em segunda etapa autorizada |
| CLICKSIGN_INITIAL_INVITE | notify, quando configurado o fluxo real validado |
| B2C_STORAGE_BUCKET | b2c-finance-files, mantendo o bucket privado |
| POSTGRES_PRISMA_URL / POSTGRES_URL_NON_POOLING | preservar credenciais reais, conferir identidade e conectividade; não importar URLs de homologação |
| NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY | conferir mesmo projeto e permissões; nunca expor a service role ao navegador |
| SESSION_SECRET | preservar a credencial real existente; não gerar outra sem plano para as sessões |
| CONTRACT_INTEGRATION_ENCRYPTION_KEY | nova chave dedicada de 32 bytes em base64; guardar fora do Git e manter cópia protegida |
| GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET | cliente OAuth autorizado para produção, segredo só no servidor |
| GOOGLE_OAUTH_REDIRECT_URI | https://finance.b2cgestao.com.br/api/integrations/google/callback |
| CONTRACT_RENDER_URL | endpoint HTTPS privado da instância de produção |
| CONTRACT_RENDER_TOKEN / CONTRACT_RENDER_CALLBACK_SECRET | credenciais dedicadas de pelo menos 32 caracteres, diferentes das da homologação |
| CONTRACT_RENDER_CALLBACK_ID | identificador opaco próprio (16–80 caracteres permitidos pelo código) |
| CONTRACT_CHAT_OPENAI_API_KEY | chave de servidor para a assistência; conferir conta/projeto e condições de retenção |
| CONTRACT_CHAT_MODEL | modelo permitido pelo código, padrão gpt-6.1-sol; conferir acesso e custo da conta |

VERCEL_PROJECT_ID/VERCEL_ENV/VERCEL_GIT_COMMIT_REF são valores do deploy. O seletor exige o projeto conhecido e o segundo estágio exige main; não falsificar esses valores para contornar as travas. O build selecionado deve ser `node scripts/build-aplicacao-seguro.mjs`. O caminho legado npm run build não substitui a entrada segura.

## 3. Google, conversão e automação

- Disponibilizar /privacidade após revisão/aprovação do texto e cadastrar a URL e o domínio no Google Cloud. Manter apenas Forms leitura e Drive drive.file quando necessário; não ampliar para Drive irrestrito. Conferir estado do aplicativo e a duração dos refresh tokens. Apps externos em modo Testando podem ter refresh token de sete dias, conforme a documentação Google. O uso por uma única pessoa não permite presumir que o app foi configurado como interno de Google Workspace.
- No Finance de produção, conectar a conta autorizada e configurar o Forms oficial, conferindo perguntas e mapeamento. Escolher conscientemente o corte inicial: não importar automaticamente o histórico inteiro só porque existe na homologação. A chave de deduplicação permanece por formulário/resposta/hash.
- Criar instância privada de conversão de produção com a imagem e fontes livres validadas, credenciais e FINANCE_CALLBACK_URL próprios. Não mudar o callback do serviço da homologação para produção. Conferir limites, fila e isolamento de rede do renderizador.
- Usar as quatro cópias inativas do gerador build-contracts-producao.mjs. Configurar referências de credenciais próprias de contas de serviço com escopos mínimos; alertas só com códigos. Não importar sobre os workflows existentes, não reutilizar tokens de homologação e não ligar enabled/C47 antes do pré-voo e da aprovação.
- Ativar primeiro os caminhos autorizados de Forms/conversão/chat; o modelo é pré-aprovado e revisores automáticos obrigatórios não devem ser reintroduzidos. Testar dados e modelo → prévia/edição → aprovação humana → assinatura. A pessoa confirma o envio e assina.

## 4. Clicksign real — segunda etapa autorizada

Conferir conta e responsável, token da conta real e webhook HMAC próprio. O token é conferido por GET antes da gravação, e as credenciais ficam cifradas. A conexão não deve ser herdada do sandbox. A liberação CLICKSIGN_PRODUCTION_ENABLED=1 exige configuração da instalação coerente e consentimento do responsável; o código atual exige essa liberação também para registrar a conexão.

Cadastrar o webhook fornecido pelo Finance, conferir assinatura HMAC e acompanhar eventos. Não criar convite para testar leitura da conta. A primeira aprovação/envio real é feita por pessoa autorizada e com destinatários conferidos; não usar contrato histórico assinado para ensaiar. Se houver resultado incerto, conciliar antes de qualquer nova tentativa. Suspender novos envios não impede GET e cancelamento específico autorizado na mesma instalação.

## 5. Aceite e reversão

Health production, autenticação e acesso privado, Forms sem duplicação, modelo/variáveis, PDF e layout, edição versionada, aprovação na mesma tela, resumo com destinatários e “convites reais”, eventos, PDF/ZIP privados e zero tarefas financeiras. Medir o fluxo humano até a solicitação de assinatura, com meta de dez minutos e sem contar a espera do destinatário como geração.

Reversão inicial: suspender novos envios, manter webhook/coleta para contratos já enviados e restaurar código compatível se necessário. Não desfazer migrações por DROP de tabelas com dados. A restauração de backup é uma operação separada, com interrupção e avaliação das escritas ocorridas após a cópia.

Nenhum item desta lista está autorizado apenas por constar neste documento. A revisão e os ensaios locais estão autorizados; migrações/configurações/publicação externas aguardam o responsável.

Referências: https://developers.google.com/identity/protocols/oauth2#expiration e https://developers.google.com/terms/api-services-user-data-policy .
