# Módulo de contratos — evolução

Documentação de origem: pacote `contratos-b2c` de 15/10/2026 (cópias nesta pasta,
com o caminho original no topo de cada arquivo). A ordem de implementação é:
domínio → fila/API → Google → documentos → revisão/agentes → chat → Clicksign →
financeiro/legado → n8n/homologação.

| Arquivo | Conteúdo |
|---|---|
| [01-ARQUITETURA.md](01-ARQUITETURA.md) | decisão central, correções obrigatórias (§3), modelo de domínio (§5), estados (§6) |
| [02-PROCESSOS-E-REGRAS.md](02-PROCESSOS-E-REGRAS.md) | caminho principal, precedência de fontes, ficha mínima, regras de mudança |
| [03-CONTRATO-DE-INTEGRACAO.md](03-CONTRATO-DE-INTEGRACAO.md) | API Finance ↔ n8n (Etapa 2 em diante) |
| [04-HOMOLOGACAO.md](04-HOMOLOGACAO.md) | critérios de aceite C01–C48 |
| [05-DECISOES-E-CONEXOES.md](05-DECISOES-E-CONEXOES.md) | decisões e conexões externas pendentes |
| [ETAPA-1-DOMINIO.md](ETAPA-1-DOMINIO.md) | o que a Etapa 1 implementou, convivência com legado, pendências |
| [ETAPA-2-FILA-API.md](ETAPA-2-FILA-API.md) | fila, API da automação, auditoria e compatibilidade com o n8n |
| [ETAPA-4-MODELOS-DOCUMENTOS.md](ETAPA-4-MODELOS-DOCUMENTOS.md) | biblioteca versionada, blocos de cláusula, geração, worker de renderização, documentos no Drive |
| [ETAPA-5-REVISAO-AGENTES.md](ETAPA-5-REVISAO-AGENTES.md) | validadores determinísticos, pipeline dos agentes pela fila, contexto/validação, pesquisa jurídica restrita, tela de revisão, custos, conjunto de avaliação e roteiro com modelo real; correção do Picker |
| [ETAPA-6-CHAT-APROVACAO.md](ETAPA-6-CHAT-APROVACAO.md) | dossiê integrado, chat (perguntas com streaming, edições pela fila), versões com antes/depois e restauração, atualidade das revisões, aprovação humana, limites e custos |
| [ETAPA-7-CLICKSIGN.md](ETAPA-7-CLICKSIGN.md) | correções da Etapa 6; envio para assinatura pela Clicksign v3 (sandbox): autorização humana, passos pela fila, conciliação, webhook com HMAC, estados, PDF assinado; referências, divergências, roteiro do sandbox; limites efetivos de IA |
| [ETAPA-8-FINANCEIRO.md](ETAPA-8-FINANCEIRO.md) | **integração financeira ADIADA (21/10/2026, desligada por padrão — ver BACKLOG)**; complementos da Etapa 7 (convite único, avisos, conciliação verificada, log e Drive automático); vínculo dossiê ↔ financeiro com confirmação humana, obrigações permanentes, renovação expressa, encerramento, legado e isolamento do sandbox |
| [ETAPA-9A-PREPARACAO.md](ETAPA-9A-PREPARACAO.md) | preparação para homologação: registros de teste fora das métricas, cobrança de contrato assinado, migrações revisadas, workflows de homologação, pendências por provedor e ações humanas |
| [CORRECAO-CADASTRO-SIGNATARIO.md](CORRECAO-CADASTRO-SIGNATARIO.md) | 22/10/2026: nome de signatário validado antes de qualquer escrita; correção autorizada do cadastro ainda não criado no MESMO envelope (migração aditiva, só local até a publicação revisada) |
| [ETAPA-9B1-BASE.md](ETAPA-9B1-BASE.md) · [INCIDENTE-2026-10-16-DB-PUSH-DEV.md](INCIDENTE-2026-10-16-DB-PUSH-DEV.md) | base da homologação: identificação explícita do ambiente, pré-voo por fases, bancos descartáveis, primeira implantação; registro do incidente no banco de desenvolvimento |
| [GUIA-HOMOLOGACAO.md](GUIA-HOMOLOGACAO.md) · [ETAPA-9B-ROTEIRO.md](ETAPA-9B-ROTEIRO.md) · [RUNBOOK-CONTRATOS.md](RUNBOOK-CONTRATOS.md) · [BACKLOG.md](BACKLOG.md) | guia único de configuração; roteiro real com matriz C01–C48 e piloto; runbook de operação; backlog |
| [homologacao-etapa-4/](homologacao-etapa-4/) | fixtures sintéticas renderizadas com o motor real (DOCX, PDF e páginas) |
| [ETAPA-3-GOOGLE.md](ETAPA-3-GOOGLE.md) | conexão Google, Forms → Entradas, pastas e arquivo no Drive, acervo; guia do Google Cloud e roteiro de homologação |
| [agentes/](agentes/) | prompts versionados, schema de saída e registro de modelos (fonte do código gerado) |
| `00-CONTEXTO-MESTRE.md`, `01-…` a `09-N8N-HOMOLOGACAO-E-ENTREGA.md` | prompts das etapas usados nesta implementação |
