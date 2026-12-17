# Etapa 1 — domínio e correções (15/10/2026)

Branch local `feat/contratos-etapa-1-dominio`, a partir de `main` @ `c42d881`.
Nada publicado, nenhuma migração aplicada fora do banco de testes local.

## Correções da seção 3 da arquitetura

| # | Defeito | Correção | Onde |
|---|---|---|---|
| 1 | Trocar o cliente no wizard mantinha nome/CNPJ/endereço do anterior | A troca recalcula as partes a partir do cliente novo e apaga variáveis livres cadastrais. Só a ficha comercial é mantida, com aviso na tela | `lib/contracts/fields.ts` (`valuesAfterClientChange`), wizard |
| 2a | `{{CPF}}` recebia `Client.document` (o CNPJ da empresa) | Empresa e representante são famílias separadas. `{{CPF}}` vai para o CPF do representante, inclusive nos modelos já gravados com o mapeamento antigo (`effectiveField` corrige na leitura) | `lib/contracts/{fields,parties,documents}.ts`, `lib/docx/template.ts` |
| 2b | `{{Data de assinatura}}` era a data de início, e o início vinha preenchido com "hoje" | Três datas independentes: assinatura, início e término da prestação. Nenhuma é inferida | `lib/contracts/terms.ts`, `lib/docx/prefill.ts` |
| 3 | `GeneratedContract.amount/commercialType/dueDay` vinham dos metadados do modelo | Vêm da ficha comercial, que também gera o texto do DOCX: um único dado alimenta o texto e os metadados | `services/contract-generation.ts` |
| 4 | O formulário público aceitava preço, prazo e datas | A página só mostra campos cadastrais. O backend recusa qualquer campo comercial. A resposta vira uma **entrada** no dossiê, sem gerar documento | `actions/public-contract-form.ts`, `app/f/[token]/page.tsx` |
| 5 | Modelo DRAFT/ARCHIVED gerava contrato pelo wizard interno | Recusado no servidor | `generateErrorFor` |
| 6 | Contar meses civis tocados: 15/10→14/01 dava 4 meses (R$ 5.200) | Conta ciclos. O plano novo é uma lista explícita de parcelas. `salvarContrato` e `generateBillingsForContract` contam ciclos | `lib/contracts/terms.ts`, `services/contract-{service,metrics}.ts` |
| 7 | Qualquer status podia virar SIGNED; um assinado podia ser excluído | Matriz de transições: assinado só vai para arquivado. Marcar "assinado" à mão fica auditado e coloca o dossiê em `NEEDS_RECONCILIATION`. Documento assinado ou ligado a uma versão do dossiê não pode ser excluído | `lib/contracts/status.ts`, `actions/contract-templates.ts` |
| 8 | A revisão mostrava só a contagem de campos | A revisão mostra cada variável com o valor que entra no documento, as partes, o cronograma e as pendências (a prévia do DOCX/PDF integral fica para a Etapa 4) | wizard |

## Dossiê (migração `20261015120000_contract_case_dossier`)

Migração aditiva: cria 7 tabelas e 11 enums. Nenhuma coluna existente muda.
`GeneratedContract`, `Contract` e `Billing` ganham apenas relações virtuais.

- `ContractCase`: tem estados independentes de documento (`documentState`), assinatura (`signatureState`) e prestação (`serviceState`). Os vínculos com cliente, modelo, link público e acordo financeiro são opcionais.
- `ContractPartySnapshot`: empresa e representante em colunas próprias. `CHECK` garante só dígitos e o tamanho certo de CPF/CNPJ.
- `ContractCommercialTerms`: centavos `Int` e datas `@db.Date`; prazo com unidade (mês ou dia); política de renovação; regra de dia útil com o calendário de feriados usado.
- `ContractPaymentScheduleItem`: guarda vencimento original e ajustado e o período de serviço. `billingId` é único (Etapa 8).
- `ContractSource` / `ContractFieldEvidence`: resposta original preservada com hash; evidência por campo, com conflito e valor anterior.
- `ContractDocumentVersion`: congela termos, partes, variáveis, hash do DOCX e hash do modelo. A versão anterior vira `SUPERSEDED`.

Invariantes no banco:
- Os filhos referenciam o dossiê por `(caseId, ownerId)`, então o banco recusa um filho com outro dono.
- `CHECK` em valores, datas, prazo e dia de vencimento.
- Índice único parcial: no máximo uma versão vigente por dossiê.
- Gatilhos de imutabilidade: termos e partes não aceitam UPDATE; de uma parcela só o `billingId` muda; o conteúdo de uma versão nunca muda; versão assinada não muda nada; versão substituída não volta a valer.
- RLS ligado em todas as tabelas novas.

## Convivência com o legado

- `GeneratedContract` antigos continuam listados, baixáveis e editáveis como antes. Não recebem dossiê retroativo nem evidência inventada.
- Contratos antigos marcados "assinado" continuam assinados. Daqui em diante não podem ser excluídos, só arquivados.
- `Contract` (financeiro) e `Billing` não são tocados pela migração. A contagem por ciclos só decide o que **falta criar**: cobranças existentes (pagas ou não) seguem intactas pelo dedupe atual. Contratos com vigência de mês cheio (01→31) têm o mesmo resultado de antes.
- `ContractTemplate.monthlyAmount/totalAmount/durationMonths` continuam como metadados da biblioteca (filtros), mas não preenchem mais contratos.
- O vínculo dossiê → acordo financeiro existe no schema (`financialContractId`), mas nenhum acordo é criado nem alterado nesta etapa.

## Conferência visual (15/10/2026)

Feita no servidor de produção local (`next start`), ligado ao banco de **testes**
local, com dados fictícios e sessão de teste. Não houve homologação pelo
responsável.

| Ponto | Resultado |
|---|---|
| Troca de cliente (Alfa → Beta) | Aviso exibido. CNPJ, endereço e representante da Alfa somem, e só a ficha comercial é mantida |
| Empresa × representante | Seções separadas. O CPF do representante começa vazio, sem cópia do CNPJ |
| Datas | Assinatura 10/10, início 15/10/2026 e término 14/01/2027 aparecem em variáveis distintas. O término foi calculado pelo prazo |
| Valores e parcelas | R$ 3.900 em 3 × R$ 1.300 (25/10, 25/11, 25/12). A pendência de mensalidade vazia bloqueou até ser preenchida. A revisão bloqueou o CNPJ vazio |
| Formulário público | Só campos cadastrais. A resposta virou "Entrada aguardando ficha comercial", sem contrato gerado. Conflito de razão social registrado como evidência pendente |
| Geração e versão | Contrato gerado, listado como "v1 · nova versão". No banco: versão 1 DRAFT, termos de 390000 centavos e cronograma com vencimento original e ajustado |

### Ajuste de vencimento: só fins de semana

A regra "próximo dia útil" (ou "dia útil anterior") **considera apenas sábado e
domingo**. Não há calendário de feriados configurado. Na conferência, 25/10/2026
(domingo) foi ajustado para 26/10, mas 25/12/2026 (Natal) ficou em 25/12. O
código aceita uma lista de feriados (`BusinessCalendar.holidays`), mas nenhuma
lista é carregada até que se decida qual calendário vale (nacional, municipal ou
bancário).

### Dados da B2C no modelo

Os dados da B2C, inclusive o CNPJ, continuam somente no texto do modelo DOCX e
não foram alterados. A parte PROVIDER do dossiê existe no schema, mas não é
preenchida.

## Pendências e decisões

1. **Drift preexistente** entre o schema e as migrações. O `prisma migrate diff` aponta `DROP INDEX "User_scopeAgencyId_idx"`, `DROP INDEX "User_workspaceOwnerId_idx"` e `ALTER TABLE "ClientStatusHistory" ALTER COLUMN "updatedAt" DROP DEFAULT`. Isso não pertence a esta etapa e foi removido do SQL. Decidir à parte.
2. **Calendário de feriados**: nenhum configurado. O ajuste de vencimento considera **só fins de semana** (ver acima).
3. **Dados da B2C (parte PROVIDER)**: o enum existe, mas nenhuma fonte foi configurada. Os dados da B2C seguem no texto do modelo.
4. **Teto de valor**: `Int` em centavos limita cada campo a R$ 21.474.836,47.
5. Antes de qualquer migração real: backup, revisão do SQL e lembrar que `npm run build` (Vercel) aplica migrações no build.
