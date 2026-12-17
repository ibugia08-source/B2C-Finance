<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/08-FINANCEIRO-E-LEGADO.md, pacote "contratos-b2c" de 15/10/2026. -->

# Etapa 8 — financeiro, renovação e contratos existentes

Vincule ContractCase/versão ao Contract financeiro existente por relação explícita. Ao assinar, apresentar conciliação com acordo/parcelas existentes; criar somente o necessário conforme política configurada. Não marcar pagamento porque houve assinatura, inclusive TCV cujo pagamento deve ter evidência própria.

Usar ContractPaymentScheduleItem como origem das cobranças. Unicidade permanente por parcela; replay de webhook não duplica. Preço total, setup, desconto e parcelas devem fechar. Prestação, vencimentos, cobrança recorrente e renovação são separados. Se houver dívida vencendo após fim da prestação prevista no acordo, preservar cronograma explícito.

Renovação expressa cria novo ciclo/contrato/versionamento; término de contrato de1 mês não gera cobrança extra. Se opção automática existir, só se cláusula/termos aprovados a preveem, com regras configuradas e notificações aplicáveis. Não confundir campo autoRenew existente com processo já implementado.

Legado: importar inventário sem sobrescrever ou reenviar; estados manuais de assinatura não ganham IDs/evidências inventados. Identificar clientes/contratos duplicados e pedir decisão no painel. Cobranças pagas e competências fechadas ficam protegidas pelos serviços atuais.

Aceite: contrato já cadastrado, parcela já paga, callback repetido, total alterado no rascunho,3 ciclos tocando4 meses,TCV antecipado, renovação expressa e cancelamento sem apagar histórico. Manter regressões de dashboard/caixa/relatórios.
