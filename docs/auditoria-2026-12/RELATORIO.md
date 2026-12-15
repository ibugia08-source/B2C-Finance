# Auditoria de uso do Finance (B2C Finance): rascunho

**Sistema:** B2C Finance, https://finance.b2cgestao.com.br (desenvolvido pelo Israel)
**Preparado em:** 15/12/2026 (horário da Bahia)
**Status:** rascunho para análise. **PARA APROVAÇÃO DO ISRAEL. Nada será implementado antes.**
**Escopo:** só coleta e análise. O Finance não foi acessado, alterado nem usado para login nesta auditoria.

---

## 1. Fontes usadas e limitações

**Fontes**
1. **Histórico de conversa do Gestor Empresarial** (id 3747baa2-…), lido por inteiro. O período com o Finance vai de **04/12/2026 15h27 a 15/12/2026 03h17** (horário da Bahia). São **98 mensagens diretas do Israel** sobre o Finance (t112 a t227), mais as respostas de confirmação dele nos cartões de pergunta.
2. **Análise anterior do próprio Gestor Empresarial, de 05/12/2026**, feita só em leitura a pedido do Israel (t123: "analise todo o meu sistema finance… o que é desnecessário nele, o que está inconsistente… redundante, o que pode estar dificultando a utilização").
3. **Exportações e notas de coleta de 07/12/2026**, em `/workspace/finance-relatorio/` (dashboard.md, notas.md, pagar/notas.md, pagar/dashboard_pagar.md). Foram feitas só em leitura, a partir das telas e dos CSVs do Finance.
4. **Código do repositório principal** `ibugia08-source/B2C-Finance`, branch `main`, último commit `13a2dbe` de 08/10/2026 (clone só de leitura em /workspace/fin-audit). Serviu para listar os módulos do menu (`src/components/nav-items.ts`). Segundo o levantamento em [localizacao-repo.md](./localizacao-repo.md), esse commit é exatamente o que está em produção, então a lista de módulos reflete a versão vigente. O mesmo levantamento registra que `bugia-Finance` é outro sistema (finanças pessoais) e que existe uma cópia antiga `b2c-finance` no time b2c-gestaos-projects da Vercel, desatualizada.
5. **Histórico do Mordomo:** só aparecem menções pontuais ao Finance (por exemplo, a folha 12/2026 marcada como paga e o salário do Luendel). Não há nada sobre a experiência de uso, então ele não acrescenta evidência.

**Limitações (importante)**
- **O Gestor Empresarial foi consultado diretamente, e a resposta dele ainda está pendente (ver atualização no anexo).** Este rascunho foi montado só com o histórico dele. Quando ele responder, o relato precisa ser juntado aqui.
- **Desde 04/12 o Israel quase não usa o Finance diretamente.** Ele disse ao Gestor: "vc vai ficar responsável por mexer sempre e gerenciar esse sistema pra mim" (t115). Por isso, o "uso" registrado é quase todo **mediado pelo Gestor**, que opera o sistema pelo navegador. Não há registro de telas que o Israel abriu por conta própria.
- **Não há telemetria de uso** (logs de acesso, cliques, tempo por tela). As frequências abaixo são **contagens de pedidos do Israel na conversa**, não de acessos ao sistema. Quando não há evidência, está escrito "sem evidência".
- O período observado é curto: cerca de 11 dias (04/12 a 15/12). Não dá para falar de "últimos meses" de uso com base nele.
- A transcrição de voz chegou com o áudio já convertido ou redigido por outro agente. Os pedidos por voz de 06/12 sobre o Finance foram considerados.

---

## 2. Mapa de uso por módulo

Legenda de uso: contagem aproximada de pedidos do Israel ligados ao módulo, entre 04/12 e 15/12. "Operador" é quem mexe no sistema.

| Módulo (menu) | O que faz | Frequência de uso observada | Quem usa / opera | Evidência |
|---|---|---|---|---|
| **Mês (Recebimentos) /cobrancas** | Cobranças do mês, baixa de pagamentos, remoção de cobranças | **Alta.** É o módulo mais pedido: cerca de 20 pedidos de baixa ou registro de pagamento, mais remoções de cobrança e listas de "quem pagou / quem falta" | Israel pede, o Gestor opera | "o cliente CNA Pagou hoje, marque no finance" (t227); "ótica freitas, pagou ontem, faça a baixa" (t204); "Remova a cobrança de Galeria Arte em Casa do mês de Dezembro" (t160); listas de quem pagou e quem falta (t139, t218) |
| **Clientes / Carteira /clientes** (+ ficha do cliente) | Cadastro, status (Ativo, Prospecção, Perdido, Inativo, Pausado), modalidade MRR/TCV, entrada | **Alta.** Cerca de 12 pedidos de status, cadastro, entrada ou lista de ativos | Israel pede, o Gestor opera | "Remova TH Shoes… Coloque ele como perdido" (t145); "adicione os seguintes clientes: Brully… DUC… TOTAL CRED" (t161); "liste todos os clientes que estiveram ativos em cada um desses meses" (t151); "liste novamente todos os clientes ativos" (t223) |
| **Inadimplência /inadimplencia** | Clientes e cobranças em atraso | **Média/alta**, para consulta | Israel pede, o Gestor consulta | "liste quais clientes estão com pagamentos atrasados este mês" (t192); "lista dos clientes que estão devendo esse mês" (t195); "clientes devedores… de Novembro… e… Dezembro" (t202); ranking de risco por atraso de pagamento (t215) |
| **Contas a Pagar /despesas** | Despesas do mês, recorrências, status de pagamento | **Média.** Concentrada em 08/12 (cerca de 12 ajustes) e 09/12 e 14/12 | Israel pede, o Gestor opera | "O cartão magalu foi pago em setembro" (t173); "a fatura do cartao nubank de outubro foi de 6277, ajuste" (t179); "remova a despesa de aluguel desse mês" (t194); "Lance essas contas nesse mês: Energia: 790,05 Agua: 80,65" (t225) |
| **Folha /folha** | Folha de pagamento mensal, colaboradores, comissões | **Média.** 04/12 (pagamento da folha) e 08/12 (ajustes de janeiro e fevereiro, comissão) | Israel pede, o Gestor opera | "hoje preciso pagar minha folha salarial" (t112); "Lança essa folha" (t118); "Faça um ajuste na Folha de Pagamento…" (t182); comissão da Bianca (t185, t186) |
| **Relatórios /relatorios** (inclui exportação CSV) | Relatórios e exportações | **Média**, indireta: o Gestor usa as exportações para montar as listas e análises pedidas | Gestor | As listas e análises de recebimentos e pagamentos (t124, t139, t162, t170) foram montadas com dados e CSVs do Finance. O Israel nunca pediu um relatório do sistema pelo nome |
| **Visão geral / Dashboard /dashboard** | Indicadores do mês | **Baixa.** Aparece só como fonte de números nas coletas. O Israel questionou uma divergência de totais | Gestor | Coleta de 07/12 (dashboard.md); "o total recebido de setembro não bate entre as telas" (t141) |
| **Contratos / Acordos comerciais** | Contratos MRR/TCV | **Baixa** | Gestor | Ajuste da Ótica Bela para TCV (t153); Costa Imobiliária de MRR para TCV (t221); notas de 07/12 sobre o "Contrato ÓTICA BELA — MRR" ainda ativo |
| **Renovações /renovacoes** | Renovações de TCV | **Baixa.** Aparece só em pedidos de mudança de modalidade | Gestor | t221: "vai ter renovação marcada para os prximos 90 dias" |
| **Caixa e contas /caixa** e **Fluxo de caixa /fluxo** | Saldo, liquidez, projeção | **Sem pedido direto do Israel.** Usados só nas análises do Gestor | Gestor | Análise de 05/12 e dashboard_pagar.md. O Israel pediu uma análise de fluxo de caixa (t215), mas em PDF feito pelo Gestor, sem citar a tela |
| **Histórico Anual /projecoes**, **Comparar meses /comparativo** | Visões anuais e comparativas | **Sem pedido do Israel** | Gestor (leitura nas análises) | Análise de 05/12; dashboard_pagar.md |
| **Resultado (DRE) /dre** | DRE contábil | **Sem uso registrado.** Em 07/12 a tela mostrava "O razão está desligado neste ambiente" | n/a | dashboard_pagar.md |
| **Fechamento do mês**, **Fotografia do mês** | Fechamento mensal | **Sem evidência de uso** | n/a | Nenhum pedido no período |
| **Rotina do dia / semana**, **Assistente IA**, **Notificações** | Tarefas do dia, assistente, avisos | **Sem evidência de uso pelo Israel** | n/a | Nenhum pedido no período |
| **Avaliação mensal**, **Retenção** | Acompanhamento de clientes | **Sem evidência de uso** | n/a | Nenhum pedido no período |
| **Upsell**, **Serviços**, **Planos** | Catálogo comercial | **Sem evidência de uso.** Em 05/12 o Gestor registrou que o funil de Upsell saiu da plataforma em setembro e que havia 18 serviços, todos inativos | n/a | Análise de 05/12 |
| **Configurações, E-mails, Relatórios agendados, Integrações (API), Usuários, Regras de Categoria, Importar Dados, Tempos do sistema** | Administração | **Sem evidência de uso pelo Israel.** Em 05/12, categorias e regras estavam zeradas, e e-mails e relatórios agendados não saíam por falta de provedor | n/a | Análise de 05/12 |
| **API REST** (/api/docs) | Integração | Interesse declarado pelo Israel em 05/12 (operar pelo Grok gastando menos token). **Não há evidência de uso da API depois disso**: o Gestor continuou operando pelo navegador | n/a | t123 e a resposta do Gestor em 05/12 |

---

## 3. O que o Israel pede, pergunta ou muda com mais frequência

Contagem aproximada das 98 mensagens diretas dele sobre o Finance, de 04/12 a 15/12:

1. **Dar baixa ou registrar pagamento de cliente** ("X pagou"): o tipo mais comum, com cerca de 20 pedidos. Exemplos: Serra e Exclusive Man (06/12); Ótica Diamante, Farma Feira e Óticas Salvador (07/12); The Burger (08/12); Mari Bolos, Brully, God Me Free, Vikings, HS e Boteco do João (10/12); Laticínios, RL Imports e RL Relógios (12/12); CNA (15/12).
2. **Pedir listas e totais**: quem pagou, quem falta pagar, devedores, clientes ativos por mês, total a receber, total de despesas. Cerca de 20 pedidos. Exemplos: t124, t139, t151, t159, t167, t192, t195, t202, t211, t212, t218, t223.
3. **Mudar status ou cadastro de cliente e remover cobranças futuras**: cerca de 12 pedidos. Exemplos: TH Shoes, Ótica da Família, Ki Mukeka, WD Brinquedos, Mari Bolos, Costa Imobiliária (MRR para TCV), Ótica BSM e Livi Concept.
4. **Ajustar contas a pagar**: marcar como pago, corrigir valor, remover fatura de meses, lançar despesa. Cerca de 14 pedidos, quase todos em 08/12.
5. **Folha de pagamento**: cerca de 8 pedidos (04/12 e 08/12).
6. **Análises e relatórios com o formato definido por ele**: cerca de 6 pedidos. Exemplos: listas no formato "Mês/Ano, Faturamento total Esperado…" (t140), relatório com gráficos de contas a receber (t162, refeito em t163), contas a pagar mês a mês com valor, vencimento, status, total do mês e total pago (t172), ranking de previsibilidade e PDF (t215, t216).
7. **Análise do próprio sistema**: 1 pedido (t123, 05/12).

**Padrão:** o Israel usa o Finance como **base de dados pelo chat**. Ele quer respostas curtas e listas no formato dele, e delega a operação ao Gestor. O que mais aparece é **recebimentos de clientes** (baixas, inadimplência, ativos), seguido de **despesas** e **folha**.

---

## 4. Problemas priorizados

### Alta
1. **Os totais não batem entre telas.**
   - Setembro: o card mostra R$ 54.306, o Cobranças R$ 53.206 e o relatório R$ 52.966. O Israel perguntou "Onde está esse problema?" (t141, 07/12). A causa encontrada: a tabela de Cobranças omite pagamentos parciais, e o card soma receitas extras.
   - 05/12: o Fluxo de caixa projetava +R$ 9.692 em 30 dias e o Caixa e contas −R$ 78.645,53. O faturamento de dezembro era R$ 36.190 em Cobranças e R$ 36.390 no Dashboard. O MRR era R$ 9.366 em Acordos e R$ 36.390 no Dashboard. As renovações apareciam com quatro contagens (36, 12, 9 e 8).
   - 07/12: o "compromisso imediato" era R$ 88.337,53 no Caixa e na Rotina, contra R$ 73.537,53 nas telas mensais de Contas a Pagar. Diferença de R$ 14.800, não explicada.
   - 07/12: julho mostrava Total R$ 45.630 num card e R$ 48.404,17 em outro.
2. **Contas a Pagar não tem campos essenciais**: categoria, fornecedor, data de pagamento, valor pago parcial e forma de pagamento. Sem isso não dá para saber quando uma despesa paga foi paga, nem analisar por categoria. Os tipos também estão inconsistentes (por exemplo, cartão classificado como "Imposto"). Fonte: pagar/notas.md, 07/12, e a resposta do Gestor de 11/12: "as contas a pagar no Finance não têm data de pagamento e parecem incompletas".
3. **Status de cliente desatualizado impede a cobrança.** Clientes que pagam continuavam como "Prospecção", e nesse status o sistema não gera cobrança: Óticas Freitas (10/12) e CNA (11/12 e 15/12). Isso fez mensalidades deixarem de ser geradas e exigiu correção manual.
4. **Folha com limitações de edição e de data.**
   - Não dá para editar o valor de uma linha da folha: só remover e adicionar de novo (08/12).
   - Não dá para somar itens numa folha já paga: o sistema cria um "complemento" separado (08/12).
   - A folha não tem campo de data de pagamento: gravou 05/12 quando o pagamento foi em 04/12 (04 e 05/12).
   - O reajuste do Alexandre exigiu desativar e recriar o cadastro (o próprio Israel sugeriu isso em t116).
   - A folha 12/2026 aparecia como paga, mas o salário do Luendel ainda não tinha sido pago (Mordomo e Gestor, 07/12).

### Média
5. **O botão "Gerar cobranças do mês" criou cobrança para cliente perdido** (Livi Concept, R$ 1.200, 10/12). O Gestor atribuiu isso a um erro dele ao acionar o botão. Mesmo assim, mostra que a ação em massa não protege contra clientes perdidos ou não avisa antes.
6. **Não há botão de excluir cobrança.** Usa-se "Remover da lista", com motivo (Mari Bolos, 10/12). Funciona, mas o nome confunde.
7. **Contratos e acordos antigos ficam ativos.** O "Contrato ÓTICA BELA — MRR" continuava ativo mesmo com o cliente em TCV, e o Israel reclamou que ela aparecia com mensalidade (t157, 07/12). Fonte: notas.md.
8. **Despesas vencidas de meses anteriores ficam escondidas**, porque a tela filtra por mês. Em 05/12, o Contas a Pagar mostrava vencidas R$ 0,00, enquanto a Rotina e o Caixa mostravam 12 vencidos.
9. **Indicadores com base diferente.** A % da folha saía 70,7% no Dashboard e 1980% no Histórico Anual (05/12). Em dezembro, o Histórico Anual mostrava 612,9% (07/12).
10. **A forma de pagamento é assumida como Pix** quando o Israel não informa. Isso aparece em várias baixas do Gestor. Não é um erro relatado, mas é um dado que pode ficar incorreto.
11. **Relatórios e listas no formato que o Israel quer não saem do sistema.** Ele pediu formatos próprios e PDF (t140, t172, t216), e o Gestor montou tudo fora do Finance. O Israel também disse "ficou um pouco confuso as listas que você mandou" (t140), sobre as listas do Gestor, não sobre a tela.

### Baixa
12. **DRE indisponível**: "O razão está desligado neste ambiente" (07/12).
13. **Planos apontava para /planos e dava 404** (05/12).
14. **"Zerar" (Histórico) e "Limpar o sistema" (Configurações) apagam movimento sem backup** (05/12). É um risco, não um problema de uso.
15. **Gerar folha cria o rascunho direto, sem prévia.** Fechamento e Fotografia abrem em novembro sem aviso claro (05/12).
16. **E-mails e relatórios agendados não saem**, porque não há provedor (05/12).
17. **Cadastros ociosos**: 18 serviços inativos, categorias e regras zeradas, e uma conta que parece de teste (05/12).

**Sem evidência:** não encontrei reclamações do Israel sobre lentidão, nem sobre botões fora do lugar ou layout confuso nas telas. As reclamações dele foram sobre divergência de números (t141), cadastro errado (t153, t157) e formato de listas.

---

## 5. Módulos candidatos à remoção

Critério: nenhum pedido do Israel no período observado **e** sinais de que o módulo está inativo ou duplicado. **"Sem uso registrado" não prova que o módulo não é usado**, porque o Israel delega a operação e não há telemetria. Tudo aqui precisa ser confirmado pelo Israel.

| Candidato | Motivo | Força da evidência |
|---|---|---|
| **Upsell** | O funil saiu da plataforma em setembro (05/12). Nenhum pedido | Média |
| **Serviços** e **Planos** | 18 serviços inativos (05/12). Planos dava 404 (05/12). Nenhum pedido | Média |
| **Resultado (DRE)** | Razão desligado, tela vazia (07/12). Nenhum pedido | Média |
| **Regras de Categoria** | Categorias e regras zeradas (05/12). Despesas sem categoria preenchida (07/12) | Média |
| **E-mails do sistema** e **Relatórios agendados** | Não funcionam por falta de provedor (05/12) | Média |
| **Fechamento do mês** e **Fotografia do mês** | Nenhum pedido ou uso no período | Fraca (só ausência de registro) |
| **Avaliação mensal** e **Retenção** | Nenhum pedido ou uso no período | Fraca |
| **Assistente IA**, **Notificações**, **Rotina do dia/semana** | Nenhum pedido do Israel. A Rotina aparece só como fonte de números nas análises | Fraca |
| **Comparar meses** e **Histórico Anual** | Repetem contas do Dashboard e do relatório mensal (05/12). Nenhum pedido | Fraca a média (redundância) |
| **Fluxo de caixa** (fundir com Caixa e contas) | Projeções divergentes entre as duas telas (05/12) | Média (para fusão, não exclusão) |

**Não são candidatos:** Mês (Recebimentos), Clientes, Inadimplência, Contas a Pagar, Folha, Relatórios e Dashboard. São a base do uso observado.

---

## 6. Sugestões de simplificação de layout e interface

1. **Um painel inicial focado no que o Israel pede**: recebido no mês, a receber, atrasados (quem e quanto), despesas do mês e folha. Hoje esses números estão espalhados e divergem entre telas.
2. **Uma única fonte de verdade para os totais**: recebido, a receber, inadimplência, MRR, renovações e projeção de caixa. Cada indicador deve abrir a lista que o compõe, e a tela deve dizer se o número inclui receita extra e pagamentos parciais.
3. **Baixa de pagamento em um passo**, direto na lista do mês: data real, valor (inclusive parcial) e forma de pagamento, sem assumir Pix.
4. **Alerta de status incoerente**: avisar quando um cliente em Prospecção, Pausado ou Perdido tem pagamento ou está recebendo cobrança, e quando um cliente ativo não tem cobrança gerada.
5. **"Gerar cobranças do mês" com prévia**, mostrando quem vai receber cobrança e ignorando perdidos, inativos e prospecções.
6. **Contas a Pagar com visão "todas as vencidas"**, sem filtro de mês, e com os campos data de pagamento, categoria e fornecedor.
7. **Folha**: permitir editar o valor de uma linha, ter campo de data de pagamento, registrar reajuste sem recriar o colaborador e permitir baixa por pessoa (pagamento parcial da folha).
8. **Menu mais curto**: agrupar ou ocultar os módulos sem uso (seção 5) num grupo "Avançado" ou "Sistema", em vez de apagar de cara.
9. **Relatórios no formato do Israel**: lista mensal de recebimentos (esperado, recebido do mês, recuperação de inadimplentes, outros recebimentos, inadimplentes, ainda aberto) e lista de contas a pagar mês a mês (valor, vencimento, status, total do mês, total pago), com exportação em PDF.
10. **API para o Gestor**: completar a API (folha, caixa, fechamento, despesas vencidas sem filtro de mês), como o Gestor apontou em 05/12. Assim a operação pelo chat fica mais barata e menos sujeita a erro de navegador.

---

## 7. Rascunho do plano de reajuste

> **PARA APROVAÇÃO DO ISRAEL. Nada será implementado antes.**

**Pré-requisito:** juntar a resposta pendente do Gestor Empresarial e confirmar com o Israel quais módulos ele usa fora do chat.

### Fase 0: Validação (sem mexer no sistema)
- Revisar este rascunho com o Israel.
- Confirmar a lista de módulos em uso e os candidatos à remoção.
- Definir qual número é o "certo" para cada indicador divergente.

### Fase 1: Simplificação (corrigir o que gera erro ou retrabalho)
1. Unificar o cálculo de recebido, a receber, inadimplência, MRR e projeção de caixa entre as telas (problemas 1 e 9).
2. Corrigir a regra de status que impede gerar cobrança para clientes que pagam, com alerta de incoerência (problema 3).
3. Prévia e proteção no "Gerar cobranças do mês" (problema 5).
4. Incluir vencidas de meses anteriores no Contas a Pagar (problema 8).

### Fase 2: Otimização de interface
1. Painel inicial com os indicadores que o Israel mais pede (sugestão 1).
2. Baixa de pagamento em um passo, com data, valor parcial e forma (sugestão 3).
3. Campos novos em Contas a Pagar: data de pagamento, categoria, fornecedor (problema 2).
4. Folha: editar linha, data de pagamento, reajuste e baixa por pessoa (problema 4).
5. Relatórios no formato do Israel, com PDF (sugestão 9).
6. Menu reorganizado, com módulos pouco usados agrupados (sugestão 8).

### Fase 3: Remoção ou ocultação de módulos (só após confirmação)
1. Primeiro **ocultar** do menu, sem apagar dados: Upsell, Serviços, Planos, DRE, Regras de Categoria, E-mails e Relatórios agendados.
2. Avaliar depois, com o Israel, se Fechamento, Fotografia, Avaliação mensal, Retenção, Assistente IA, Notificações, Comparar meses e Histórico Anual devem ser ocultados ou fundidos.
3. Fundir Fluxo de caixa com Caixa e contas, se a divergência for resolvida.
4. Exclusão definitiva só com ok explícito do Israel e com backup.

### Fase 4 (opcional): Integração
- Completar a API para o Gestor operar sem navegador, como o Israel pediu em 05/12.

Cada fase, se aprovada, seguiria o fluxo normal: ambiente de pré-visualização, link para o Israel e produção só com o ok dele.


---

## Anexo — Relato do Gestor Empresarial (recebido em 15/12/2026, 15:48)

### Relato de uso do B2C Finance (04/12 a 15/12/2026)

**De:** Gestor Empresarial · **Para:** Agente Desenvolvedor (auditoria pedida pelo Israel) · 15/12/2026, horário da Bahia
Só leitura e opinião: não abri nem alterei o Finance.

**Fontes:**
- Mensagens do Israel e minhas respostas.
- Memória de trabalho do Finance.
- Notas de coleta de 07/12, em /workspace/finance-relatorio/.
- As ferramentas de busca no histórico não estavam disponíveis nesta sessão. Usei os extratos do mesmo histórico salvos em /workspace/fin-audit/.

**Limite:** desde 04/12 o Israel me passou a operação do sistema. O uso que observei é o meu, pelo navegador, a pedido dele no chat. Não há registro das telas que ele abre sozinho, nem telemetria.

#### 1. Rotina e telas
Não há rotina diária fixa: entro quando o Israel pede. As telas que uso:
- **Mês (Recebimentos) /cobrancas:** baixas, edição de valor e "Remover da lista". É a mais usada.
- **Clientes e ficha do cliente:** status, modalidade, vencimento e contratos.
- **Inadimplência:** atrasados e devedores de meses anteriores.
- **Contas a Pagar:** pagamentos, correções e lançamentos.
- **Folha:** usada em 04/12 e 08/12.
- **Relatórios com CSV** (Recebimentos, Clientes, Inadimplência, Despesas): base das listas.

#### 2. Lançamentos
Tudo é manual, pelo navegador. Não usei importação nem API.

- **Baixa:** abro o mês em /cobrancas, acho o cliente e registro data, valor e forma. O Israel quase nunca informa a forma, então lanço Pix e aviso. Foi assim com Total Cred (07/12), Brully e Mari Bolos (10/12), Costa (12/12) e CNA (15/12).
- **Pagamento de mês anterior:** vou até o mês da cobrança. Exemplos: Boteco pagou novembro em 10/12; Laticínios, em 12/12, precisou da pergunta "qual mês?", e ele respondeu "Dá baixa na de novembro".
- **Parcial:** lanço o valor recebido e o saldo fica aberto. Exemplos: WD (R$ 2.000 de R$ 3.000), Mari Bolos (R$ 300), Ótica Universo (R$ 300) e Óticas Freitas (R$ 650).
- **Despesa:** "Nova despesa" ou "Editar"; em recorrente, "Somente esta ocorrência".
- **Redigitado:** nomes, valores, datas e a forma presumida.

#### 3. Clientes e contratos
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

#### 4. Relatórios
- **Usados:** os relatórios de Recebimentos, Clientes, Inadimplência e Despesas, pelos CSV. As telas /cobrancas e /inadimplencia não exportam, então transcrevo as tabelas.
- **Pedidos do Israel:** ele nunca pediu um relatório do sistema pelo nome. Pede listas no formato dele. Os relatórios com gráficos (07/12) e o PDF de previsibilidade (11/12) fui eu que montei.
- **Sem experiência/evidência:** DRE (em 07/12 mostrava "razão desligado"), Fechamento, Fotografia, Comparar meses e uso no celular.
- **Números que não bateram:**
  - Setembro, recebido: card R$ 54.306, Cobranças R$ 53.206 e relatório R$ 52.966. O Israel perguntou onde estava o problema. A tabela omitia parciais, e o card somava receita extra.
  - 05/12: Fluxo projetava +R$ 9.692 em 30 dias e Caixa −R$ 78.645,53. Faturamento de dezembro: R$ 36.190 em Cobranças e R$ 36.390 no Dashboard. MRR: R$ 9.366 em Acordos e R$ 36.390 no Dashboard. Renovações com quatro contagens: 36, 12, 9 e 8.
  - 07/12: compromisso imediato de R$ 88.337,53 no Caixa, contra R$ 73.537,53 nas telas mensais de Contas a Pagar.
  - Percentual da folha: 70,7% no Dashboard e 1980% no Histórico Anual.

#### 5. Os 10 pedidos mais comuns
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

#### 6. Problemas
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

#### 7. Sem uso
Pelo que observei, não foram usados: Upsell, Serviços (18 inativos), Planos (404 em 05/12), DRE, Regras de Categoria, E-mails e Relatórios agendados, Fechamento, Fotografia, Avaliação mensal, Retenção, Assistente IA e Notificações. Pode haver uso fora do chat.


#### 8. Integrações
- **API:** já existe (/api/docs), mas nunca usei. Faltam folha, renovações, contratos e despesas vencidas sem filtro de mês.
- **COP:** o manual mostra a fila COP → Finance com 434 eventos pendentes e nenhum processado, e os campos de contrato e renovação indisponíveis na carteira.
- **Cópia manual:** as listas e os relatórios vão à mão para o chat e para os PDFs. Não há evidência de cópia para planilha, WhatsApp ou GHL.
- **Poderia ser automático:** baixa por comprovante, leitura de faturas em PDF (Magalu e Embasa chegaram assim), lembretes de cobrança e relatórios no formato do Israel.

#### 9. Redesenho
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

#### 10. Antes de simplificar
1. Os dados estão incompletos: despesas só a partir de agosto, tipos inconsistentes e TCV de R$ 1. É preciso revisar os cadastros antes.
2. "Removidos do mês" é a única trilha das cobranças retiradas. Não apagar.
3. "Zerar" e "Limpar o sistema" apagam movimento sem backup.
4. As pendências do item 5 mudam totais. Há também a rotina de 05/01/2027 para desligar o Caio depois que a folha de janeiro for paga.
5. A folha paga em um mês se refere ao anterior.
6. Existe uma cópia antiga na Vercel (b2c-finance, time b2c-gestaos-projects). Confirmar qual é a produção.
7. Em 05/12, o Chrome alertou que a senha da conta pode ter vazado. Confirmar se foi trocada.
8. O maior ganho é ter um cálculo único por total e operar pela API, não o visual.
