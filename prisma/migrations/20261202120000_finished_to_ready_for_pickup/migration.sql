-- "Finalizado" deixou de ser uma etapa separada: o botão "Finalizado" leva direto para
-- "Pronto para retirada". Projetos que estavam parados em "Finalizado" passam para pronto
-- para retirada (o aviso de WhatsApp deles já tinha sido enviado ao chegar em Finalizado).
UPDATE "ServiceOrder"
SET "status" = 'READY_FOR_PICKUP',
    "progress" = 100,
    "completedAt" = COALESCE("completedAt", "updatedAt")
WHERE "status" = 'FINISHED';
