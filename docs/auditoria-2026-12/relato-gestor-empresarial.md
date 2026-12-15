# Relato de uso do B2C Finance (04/12 a 15/12/2026)

**De:** Gestor Empresarial · **Para:** Agente Desenvolvedor (auditoria pedida pelo Israel) · 15/12/2026, horário da Bahia
Só leitura e opinião: não abri nem alterei o Finance.

**Fontes:**
- Mensagens do Israel e minhas respostas.
- Memória de trabalho do Finance.
- Notas de coleta de 07/12, em /workspace/finance-relatorio/.
- As ferramentas de busca no histórico não estavam disponíveis nesta sessão. Usei os extratos do mesmo histórico salvos em /workspace/fin-audit/.

**Limite:** desde 04/12 o Israel me passou a operação do sistema. O uso que observei é o meu, pelo navegador, a pedido dele no chat. Não há registro das telas que ele abre sozinho, nem telemetria.

## 1. Rotina e telas
Não há rotina diária fixa: entro quando o Israel pede. As telas que uso:
- **Mês (Recebimentos) /cobrancas:** baixas, edição de valor e "Remover da lista". É a mais usada.
- **Clientes e ficha do cliente:** status, modalidade, vencimento e contratos.
- **Inadimplência:** atrasados e devedores de meses anteriores.
- **Contas a Pagar:** pagamentos, correções e lançamentos.
- **Folha:** usada em 04/12 e 08/12.
- **Relatórios com CSV** (Recebimentos, Clientes, Inadimplência, Despesas): base das listas.

## 2. Lançamentos
Tudo é manual, pelo navegador. Não usei importação nem API.

- **Baixa:** abro o mês em /cobrancas, acho o cliente e registro data, valor e forma. O Israel quase nunca informa a forma, então lanço Pix e aviso. Foi assim com Total Cred (07/12), Brully e Mari Bolos (10/12), Costa (12/12) e CNA (15/12).
- **Pagamento de mês anterior:** vou até o mês da cobrança. Exemplos: Boteco pagou novembro em 10/12; Laticínios, em 12/12, precisou da pergunta "qual mês?", e ele respondeu "Dá baixa na de novembro".
- **Parcial:** lanço o valor recebido e o saldo fica aberto. Exemplos: WD (R$ 2.000 de R$ 3.000), Mari Bolos (R$ 300), Ótica Universo (R$ 300) e Óticas Freitas (R$ 650).
- **Despesa:** "Nova despesa" ou "Editar"; em recorrente, "Somente esta ocorrência".
- **Redigitado:** nomes, valores, datas e a forma presumida.

## 3. Clientes e contratos
- **Desconto pontual:** exige editar a cobrança. The Burger (08/12) foi para R$ 700 em dezembro, e janeiro também ficou em R$ 700 sem explicação.
- **Atraso:** é comum. Entre setembro e novembro, só 30% das cobranças foram pagas até o vencimento, e 90% do valor entrou por volta do dia 43 (análise de 11/12).
- **Status:**
  - "Perdido / Cancelado" com data funciona: tira as cobranças futuras e mantém as anteriores (Mari Bolos, 10/12; Ótica BSM, 12/12).
  - "Prospecção" não gera cobrança, e isso escondeu mensalidades de Óticas Freitas (10/12) e CNA (11/12 e 15/12).
  - Há status desatualizados: WD estava Pausado e Habit continuava Ativa sem cobrança desde a renovação de 04/11 (07/12).
- **MRR para TCV:** o formulário não cria cobrança. Na Costa (12/12), editei dezembro de R$ 1.200 para R$ 3.000 e removi janeiro e fevereiro.
- **O que falta no cadastro:**
  - Aura Clinic, Edific e Sofá Realeza estão com TCV de R$ 1.
  - O "Cliente desde" de muitos clientes é 04/09, data da importação.
  - A CNA tinha vencimento no dia 25, e o certo era 15.
  - A WD foi reativada como TCV sem duração informada, e usei 3 meses por analogia.
  - O contrato antigo "ÓTICA BELA — MRR" seguia ativo em Acordos.

## 4. Relatórios
- **Usados:** os relatórios de Recebimentos, Clientes, Inadimplência e Despesas, pelos CSV. As telas /cobrancas e /inadimplencia não exportam, então transcrevo as tabelas.
- **Pedidos do Israel:** ele nunca pediu um relatório do sistema pelo nome. Pede listas no formato dele. Os relatórios com gráficos (07/12) e o PDF de previsibilidade (11/12) fui eu que montei.
- **Sem experiência/evidência:** DRE (em 07/12 mostrava "razão desligado"), Fechamento, Fotografia, Comparar meses e uso no celular.
- **Números que não bateram:**
  - Setembro, recebido: card R$ 54.306, Cobranças R$ 53.206 e relatório R$ 52.966. O Israel perguntou onde estava o problema. A tabela omitia parciais, e o card somava receita extra.
  - 05/12: Fluxo projetava +R$ 9.692 em 30 dias e Caixa −R$ 78.645,53. Faturamento de dezembro: R$ 36.190 em Cobranças e R$ 36.390 no Dashboard. MRR: R$ 9.366 em Acordos e R$ 36.390 no Dashboard. Renovações com quatro contagens: 36, 12, 9 e 8.
  - 07/12: compromisso imediato de R$ 88.337,53 no Caixa, contra R$ 73.537,53 nas telas mensais de Contas a Pagar.
  - Percentual da folha: 70,7% no Dashboard e 1980% no Histórico Anual.

## 5. Os 10 pedidos mais comuns
1. Dar baixa: "X pagou hoje/quinta". Cerca de 20 pedidos.
2. Quem já pagou e quem falta pagar no mês (12/12).
3. Atrasados e vencimentos de hoje (08/12 e 15/12).
4. Devedores de meses anteriores (10/12).
5. Recebimentos mensais no formato dele: esperado, recebido referente ao mês, recuperação, outros, inadimplentes e ainda aberto (07/12).
6. Clientes ativos por mês, com "TCV -" ou "MRR -" antes do nome (07/12 e 12/12).
7. Contas a pagar mês a mês (08/12).
8. Cancelar cliente ou mudar status e remover cobranças (TH Shoes, Ótica da Família, Mari Bolos, Ótica BSM).
9. Folha (04/12 e 08/12).
10. Análises: gráficos de recebimentos e de contas a pagar, e ranking de previsibilidade em PDF.

**Pendências sem resposta:**
- Tirar o aluguel de janeiro em diante.
- Corrigir o Magalu de novembro para R$ 5.794,88, com vencimento em 16/11.
- Lançar as 3 contas de água da Embasa (R$ 122,28). Em 14/12 entrou uma água de R$ 80,65, com valor diferente.
- Corrigir os TCV de R$ 1.
- Galeria Arte em Casa e Ótica Bela, ativas com dezembro removido.
- Voltar janeiro do The Burger para R$ 1.000.
- Renomear "Nubank escritório".
- Reabrir a folha de novembro, onde a comissão da Bianca ainda aparece.
- Corrigir a data da folha de dezembro, gravada como 05/12 em vez de 04/12.

## 6. Problemas
| Problema | Onde | Frequência |
|---|---|---|
| Totais diferentes entre telas | Dashboard, Cobranças, relatórios, Caixa, Fluxo | 05/12 e 07/12; é estrutural |
| Cobrança não se exclui, só "Remover da lista" | /cobrancas | Toda remoção |
| "Gerar cobranças do mês" criou cobrança para a Livi, que é perdida (R$ 1.200) | /cobrancas | 1 vez, 10/12, por erro meu; desde então evito |
| Cliente em Prospecção fica sem cobrança | Clientes | 2 clientes |
| Mudança para TCV não gera cobrança | Editar cliente | Costa, 12/12 |
| "Recebido no mês" e "referente ao mês" se confundem | Recebimentos | Vários casos |
| Despesa sem data e forma de pagamento, categoria e fornecedor | /despesas | Sempre |
| Despesas faltando ou erradas | /despesas | Luz e água ausentes até 14/12; Magalu errado; cerca de 12 correções em 08/12 |
| Vencidas de meses anteriores escondidas | /despesas | 05/12 |
| Folha: linha não editável, folha paga não aceita item, sem data de pagamento | /folha | 04/12 e 08/12 |
| Folha nomeada pelo mês do pagamento | /folha | Confunde sempre |
| Pix presumido | Baixas | Quase todas |
| Navegador, várias telas por ação | Tudo | Sempre |

## 7. Sem uso
Pelo que observei, não foram usados: Upsell, Serviços (18 inativos), Planos (404 em 05/12), DRE, Regras de Categoria, E-mails e Relatórios agendados, Fechamento, Fotografia, Avaliação mensal, Retenção, Assistente IA e Notificações. Pode haver uso fora do chat.


## 8. Integrações
- **API:** já existe (/api/docs), mas nunca usei. Faltam folha, renovações, contratos e despesas vencidas sem filtro de mês.
- **COP:** o manual mostra a fila COP → Finance com 434 eventos pendentes e nenhum processado, e os campos de contrato e renovação indisponíveis na carteira.
- **Cópia manual:** as listas e os relatórios vão à mão para o chat e para os PDFs. Não há evidência de cópia para planilha, WhatsApp ou GHL.
- **Poderia ser automático:** baixa por comprovante, leitura de faturas em PDF (Magalu e Embasa chegaram assim), lembretes de cobrança e relatórios no formato do Israel.

## 9. Redesenho
- **Fica:** Cobranças, Clientes, Inadimplência, Contas a Pagar e Folha.
- **Vai para "Avançado", oculto e sem apagar:** Upsell, Serviços, Planos, DRE, Regras de Categoria, E-mails e Relatórios agendados.
- **Junta:**
  - Dashboard, Comparar meses e Histórico Anual.
  - Caixa e Fluxo.
  - Inadimplência dentro do mês.
  - Contratos, Acordos e Renovações na ficha do cliente.
- **Tela inicial:** recebido no mês e referente ao mês, a receber, atrasados, vencimentos de hoje, despesas por status e próxima folha. Cada número abre a lista que o forma, no formato do Israel, com PDF.
- **Melhorias pontuais:**
  - Baixa em um passo.
  - Alerta de status incoerente.
  - Prévia no "Gerar cobranças".
  - Despesas com data de pagamento, categoria e todas as vencidas.
  - Folha com linha editável.

## 10. Antes de simplificar
1. Os dados estão incompletos: despesas só a partir de agosto, tipos inconsistentes e TCV de R$ 1. É preciso revisar os cadastros antes.
2. "Removidos do mês" é a única trilha das cobranças retiradas. Não apagar.
3. "Zerar" e "Limpar o sistema" apagam movimento sem backup.
4. As pendências do item 5 mudam totais. Há também a rotina de 05/01/2027 para desligar o Caio depois que a folha de janeiro for paga.
5. A folha paga em um mês se refere ao anterior.
6. Existe uma cópia antiga na Vercel (b2c-finance, time b2c-gestaos-projects). Confirmar qual é a produção.
7. Em 05/12, o Chrome alertou que a senha da conta pode ter vazado. Confirmar se foi trocada.
8. O maior ganho é ter um cálculo único por total e operar pela API, não o visual.
