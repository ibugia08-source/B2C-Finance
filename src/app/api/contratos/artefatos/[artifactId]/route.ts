import { createHash } from "crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { getFile } from "@/lib/storage";

/**
 * ARQUIVOS ASSINADOS NO FINANCE (25/10/2026) — PDF assinado e pacote de
 * evidências (ZIP) do envelope, servidos do armazenamento PRIVADO: sessão,
 * `contratos.baixar_contrato` e escopo do dono (outro dono = 404, pela
 * extensão do Prisma); só artefatos ligados a um envelope deste dossiê.
 * Nada de URL pública ou permanente; conteúdo conferido pelo hash. O log
 * técnico de eventos (JSON) não é documento do cliente: só com `tecnico=1`.
 *   ?baixar=1 (anexo; padrão: inline)
 */
export const dynamic = "force-dynamic";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export async function GET(req: NextRequest, props: { params: Promise<{ artifactId: string }> }) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return new NextResponse("Não autenticado.", { status: 401 });
  if (!hasPermission(user, "contratos.baixar_contrato")) return new NextResponse("Sem permissão.", { status: 403 });
  const a = await prisma.contractArtifact.findFirst({ where: { id: params.artifactId }, select: { id: true, caseId: true, versionId: true, role: true, format: true, mimeType: true, fileName: true, sha256: true, storagePath: true } });
  if (!a?.caseId) return new NextResponse("Não encontrado.", { status: 404 });
  const env = await prisma.contractSignatureEnvelope.findFirst({ where: { caseId: a.caseId, OR: [{ signedArtifactId: a.id }, { evidenceArtifactId: a.id }, { eventsLogArtifactId: a.id }] }, select: { id: true, eventsLogArtifactId: true } });
  if (!env) return new NextResponse("Não encontrado.", { status: 404 });
  const tecnico = env.eventsLogArtifactId === a.id;
  if (tecnico && req.nextUrl.searchParams.get("tecnico") !== "1") return new NextResponse("Log técnico disponível só sob pedido explícito.", { status: 404 });
  let buf: Buffer;
  try {
    buf = await getFile(a.storagePath);
  } catch {
    return new NextResponse("Arquivo não encontrado no armazenamento privado.", { status: 404 });
  }
  if (sha(buf) !== a.sha256) return new NextResponse("Integridade: o arquivo guardado não confere com o hash registrado.", { status: 409 });
  const nome = a.fileName.replace(/[^\p{L}\p{N} ._()-]/gu, "_").slice(0, 150) || "arquivo";
  const baixar = req.nextUrl.searchParams.get("baixar") === "1";
  return new NextResponse(new Uint8Array(buf), {
    status: 200,
    headers: {
      "Content-Type": a.format === "PDF" ? "application/pdf" : a.mimeType || "application/octet-stream",
      "Content-Length": String(buf.length),
      "Content-Disposition": `${baixar || a.format !== "PDF" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(nome)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
