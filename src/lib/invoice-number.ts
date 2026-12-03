import type { AppTx } from "@/lib/prisma";

export interface ExistingInvoice {
  id: string;
  number: string;
  issuerName: string | null;
  createdAt: Date;
}

/**
 * Nota fiscal ativa (não cancelada) já cadastrada com este número — qualquer emitente.
 * Compara sem diferenciar maiúsculas/minúsculas, sem espaços e sem zeros à esquerda
 * ("000123" é a mesma nota que "123").
 */
export async function findInvoiceByNumber(db: Pick<AppTx, "$queryRaw">, number?: string | null) {
  const value = number?.trim();
  if (!value) return null;
  const [row] = await db.$queryRaw<ExistingInvoice[]>`
    SELECT "id", "number", "issuerName", "createdAt"
    FROM "Invoice"
    WHERE "status" <> 'CANCELLED'
      AND "number" IS NOT NULL
      AND ltrim(lower(trim("number")), '0') = ltrim(lower(${value}), '0')
    ORDER BY "createdAt" ASC
    LIMIT 1`;
  return row ?? null;
}

/** Mensagem padrão de bloqueio. */
export function duplicateInvoiceMessage(existing: ExistingInvoice) {
  const when = new Date(existing.createdAt).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
  const issuer = existing.issuerName?.trim() ? ` — ${existing.issuerName.trim()}` : "";
  return `A nota fiscal nº ${existing.number} já foi cadastrada${issuer} em ${when}. Não é permitido cadastrar a mesma nota duas vezes.`;
}
