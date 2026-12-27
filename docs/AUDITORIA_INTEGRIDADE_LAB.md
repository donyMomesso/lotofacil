# Auditoria de integridade do laboratório

A conferência existente continua usando os mesmos métodos e sementes. A auditoria é gravada em `laboratorio_execucoes.resumo_json.auditoria`, sem migração D1. Os campos antigos continuam disponíveis.

- Contagem total e distinta de combinações, duplicatas globais e por estratégia, fallbacks (quando o filtro esgota as tentativas).
- Histograma de 0 a 15 acertos, bruto e deduplicado. Registros inválidos ou conferências incompletas não são persistidos como sucesso.
- Hashes SHA-256 do histórico, resultado e sequência reconstruída, com versão da auditoria. A versão não identifica por si só todo o código de geração.
- Referência de expectativa sob sorteios justos: para N combinações distintas, N × 150 / 3.268.760 acertos de 14 e N / 3.268.760 acertos de 15, em média. Não é a probabilidade de ao menos um acerto, que depende da cobertura e sobreposição da amostra.
- `GET /api/laboratorio/status` inclui `auditoria_ultimos_5`. Rodadas antigas sem auditoria são marcadas explicitamente como não auditadas.

**Limitação:** o sistema grava a semente antes do concurso, mas reconstrói a amostra após o resultado. O hash de reconstrução não prova que a amostra foi congelada antes do sorteio. Nenhum resultado histórico é inventado; uma futura fase poderá registrar compromisso imutável de amostra e versão antes do sorteio. A auditoria mede integridade e não demonstra previsão ou fraude.

Testes: `node --test lab_integridade.test.mjs`.
