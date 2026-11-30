-- Ano do veículo deixa de ser obrigatório. Só remove o NOT NULL.
ALTER TABLE "Vehicle" ALTER COLUMN "year" DROP NOT NULL;
