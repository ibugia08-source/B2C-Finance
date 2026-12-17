<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/05-DECISOES-E-CONEXOES.md, pacote "contratos-b2c" de 15/10/2026. Fonte original preservada; atualize lá e recopie, ou registre aqui a divergência. -->

# Decisões propostas e conexões necessárias

## Decisões já apoiadas pelo histórico

- Desenvolver o aplicativo dentro do projeto existente no VS Code.
- Usar os modelos B2C e preservar sua identidade visual.
- Google Forms continua sendo uma origem de dados.
- Manter pasta de contrato por cliente no Drive.
- Usar Clicksign para envio e assinatura; ZapSign fica como alternativa futura por adaptador, sem duplicar envios.
- Manter leitura/revisão e aprovação do responsável antes de enviar ao cliente.
- Chat de ajustes dentro do Finance é viável e integra a arquitetura.
- n8n coordena automações e etapas dos agentes; não substitui o banco contratual.

## Escolhas técnicas propostas nesta entrega

| Escolha | Motivo | Quando rever |
|---|---|---|
| Forms API com sincronização incremental | mantém IDs de resposta e independe da planilha | migrar a Pub/Sub se a latência/volume justificar |
| Google/Clicksign via adaptadores no Finance | compartilhar regras, autorização e checkpoints | somente se houver separação futura de serviço mantendo mesmo contrato |
| n8n consome fila autenticada | não expõe novo webhook de tarefa nem precisa guardar contrato como estado principal | eventos de wake-up podem reduzir latência mais tarde |
| Responses no worker de agentes | schemas, modelo configurável e chamadas longas fora do request da UI | avaliar latência/custo por perfil |
| DOCX padrão + worker PDF | conservar layout existente e congelar documento aprovado | trocar motor só com regressão visual |
| Storage privado + Drive | acesso pelo sistema e arquivo na organização atual | revisar retenção e custos sem perder evidências |
| GPT-6.1 Sol padrão; Astra aprofundado | qualidade/custo conforme documentação atual | homologar com casos B2C antes de produção |

Essas escolhas não equivalem a confirmação de planos, licenças, credenciais ou desempenho.

## Informações que precisam existir na configuração final

1. Conta Google que tem acesso às respostas, ID do formulário e consentimento OAuth do aplicativo Finance. O acesso do conector deste chat não concede acesso à aplicação desenvolvida.
2. Pasta raiz e pastas existentes que serão vinculadas. Escolher a pasta correta quando nomes coincidirem.
3. Projeto/chave OpenAI para o n8n e para o chat/research quando aplicável; orçamento e modelos disponíveis. Guardar em credenciais/vault apropriado, não neste chat ou em arquivos versionados.
4. Conta e token Clicksign sandbox; posteriormente produção, recursos habilitados no plano e segredo de webhook.
5. Assinante da B2C, papel e autenticação escolhida. Não presumir e-mail pessoal/CPF a partir de documento de cliente antigo.
6. Serviço de renderização e fontes homologadas, acessível sem depender do computador local.
7. Política de criação/vínculo financeiro após assinatura e quem pode aprovar, enviar e cancelar.
8. Data de corte para importação histórica Forms e quais modelos serão promovidos à biblioteca aprovada.

Nenhum desses segredos precisa ser enviado por mensagem. O painel de integração deve permitir cadastro/consentimento diretamente.

## Dependência entre as frentes

Frente 1 — arquitetura: documentada neste pacote.

Frente 2 — VS Code: contexto mestre e nove etapas de implementação, com critérios de aceite.

Frente 3 — n8n: workflows preparados/importados conforme status da entrega. A operação ponta a ponta depende de implementar a frente 2 e conectar as contas. Não é possível validar envio/arquivo/assinatura com endpoints que ainda não existem. Por isso a configuração inicial permanece em rascunho, e a homologação é uma etapa real do projeto.
