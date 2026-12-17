<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/03-GOOGLE-FORMS-E-DRIVE.md, pacote "contratos-b2c" de 15/10/2026. Fonte original preservada; atualize lá e recopie, ou registre aqui a divergência. -->

# Etapa 3 — Google Forms e arquivo Drive

Implemente conexão OAuth Google no Finance e adaptadores servidor, com tokens criptografados, state, conta/scopes visíveis e reconexão. Não usar credenciais do conector do chat. Consulte documentação oficial de Forms/Drive/Picker.

Forms: seleção do formId acessível, mapear questionId a campos cadastrais, guardar versão do mapeamento, paginação e filtro timestamp com sobreposição/deduplicação. Persistir resposta/revisão antes de avançar cursor. Edição da resposta vira pendência para contrato aprovado. Histórico inicial somente caixa de entradas; data de corte explícita para novos eventos. UI Entradas mostra faltas e permite vincular cliente existente sem duplicar CNPJ.

Drive: raiz padrão configurável `19IXEfEbQWkVsTUsaGMuDSXi_Sta3KoNc`, seleção pelo Picker, associação clientId→folderId, criação da pasta `CONTRATO <cliente>`, arquivos por versão e operações idempotentes. Não mover/excluir acervo. Pastas homônimas exigem escolha; existem duas de Ótica Diamante. Validar pasta/owner/capabilities antes de gravar. Seleção de pasta com drive.file não deve prometer acesso recursivo ao acervo antigo.

Implementar importação de contratos atuais: inventário, candidatos a cliente, prévia, vínculo manual, hash/MIME, status legado e retomada. Não enviar contratos históricos automaticamente. Google Docs e DOCX são tipos diferentes; arquivar formato editável adequado e PDF congelado. Não armazenar análise interna em pasta compartilhada com o cliente. Não tornar arquivos públicos.

Testar paginação, eventos repetidos, resposta alterada, token expirado, access denied, arquivos fora da raiz, duas pastas com mesmo nome, timeout de criação/upload e retomada sem duplicar. Criar modo de homologação com pasta/teste dedicada; não usar acervo real para testes destrutivos.
