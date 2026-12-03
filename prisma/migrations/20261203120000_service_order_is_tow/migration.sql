-- Projeto de guincho (aba "Guinchos"). Só adiciona a coluna; os projetos existentes ficam como não-guincho.
ALTER TABLE "ServiceOrder" ADD COLUMN "isTow" BOOLEAN NOT NULL DEFAULT false;
