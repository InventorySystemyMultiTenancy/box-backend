-- Projetos finalizados (desde o "Finalizado" em uma etapa, 02/12/2026) que mandaram o aviso
-- de finalizado mas ficaram sem conta a receber: a cobrança só somava problemas marcados
-- como concluídos e, sem nenhum, dava zero e não era criada. Cria agora a cobrança pendente
-- com a regra nova (todo problema não reprovado; sem nenhum valor, o valor inicial
-- estimado; franquia do seguro descontada). Sem valor nenhum, entra com R$ 0,00 para o
-- financeiro acertar. Não toca em projeto que já tem qualquer conta a receber (mesmo
-- cancelada) ou lançamento antigo de receita da entrega. Roda uma vez só (migração).
WITH candidates AS (
  SELECT
    so."id",
    so."hasInsurance",
    so."deductibleAmount",
    v."ownerId",
    'Serviços — ' || COALESCE(NULLIF(trim(v."plate"), ''), v."brand" || ' ' || v."model") AS description,
    COALESCE(
      NULLIF((SELECT SUM(COALESCE(a."estimatedValue", 0)) FROM "Approval" a
              WHERE a."serviceOrderId" = so."id" AND a."status" <> 'REJECTED'), 0),
      so."estimatedMin",
      0
    ) AS gross
  FROM "ServiceOrder" so
  JOIN "Vehicle" v ON v."id" = so."vehicleId"
  WHERE so."status" IN ('READY_FOR_PICKUP', 'FINISHED')
    AND so."completedAt" >= TIMESTAMP '2026-12-02 00:00:00'
    AND NOT EXISTS (SELECT 1 FROM "AccountReceivable" ar WHERE ar."serviceOrderId" = so."id")
    AND NOT EXISTS (
      SELECT 1 FROM "FinancialEntry" fe
      WHERE fe."serviceOrderId" = so."id" AND fe."type" = 'INCOME' AND fe."category" IN ('PROJETO', 'ENTREGA_EXTRA')
    )
),
priced AS (
  SELECT
    c.*,
    LEAST(c.gross, GREATEST(0, CASE WHEN c."hasInsurance" THEN COALESCE(c."deductibleAmount", 0) ELSE 0 END)) AS discount
  FROM candidates c
)
INSERT INTO "AccountReceivable" (
  "id", "description", "category", "clientId", "serviceOrderId", "amount",
  "orderGrossAmount", "deductibleAmount", "dueDate", "status", "notes", "createdAt", "updatedAt"
)
SELECT
  md5('finished-order-receivable-' || p."id"),
  p.description,
  'SERVIÇO',
  (SELECT cl."id" FROM "Client" cl WHERE cl."userId" = p."ownerId"),
  p."id",
  ROUND(p.gross - p.discount, 2),
  CASE WHEN p.discount > 0 THEN ROUND(p.gross, 2) END,
  CASE WHEN p.discount > 0 THEN ROUND(p.discount, 2) END,
  NULL,
  'PENDING',
  CASE WHEN p.gross - p.discount <= 0 THEN 'Projeto finalizado sem valor lançado — edite o valor desta conta.' END,
  now(),
  now()
FROM priced p;
