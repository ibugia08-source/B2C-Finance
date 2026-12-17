import { createHash } from "crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { getFile } from "@/lib/storage";

/**
 * ARQUIVOS DA VERSÃO (Etapa 4) — só com sessão e `contratos.baixar_contrato`,
 * escopado pelo dono (outro dono = 404). Storage é privado: nada de URL
 * pública. PDF e DOCX são conferidos pelo hash registrado antes de sair.
 *   ?tipo=pdf|docx|pagina  &n=<página>  &baixar=1 (anexo; padrão: inline)
 * Só LEITURA: baixar não aprova, não envia e não muda estado (25/10/2026).
 * Versão ainda não aprovada/assinada sai com "RASCUNHO" no nome do arquivo.
 */
export const dynamic = "force-dynamic";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/**
 * Falha do armazenamento vira 503 com texto (a prévia mostra e oferece "Tentar de novo"), não exceção crua.
 * Log só com id da versão, tipo e CÓDIGO SEGURO (safeErrorCode): nunca mensagem, caminho, token ou texto do provedor.
 */
async function lerArquivo(path: string, ctx: { versionId: string; tipo: string }): Promise<{ ok: true; buf: Buffer } | { ok: false; res: NextResponse }> {
  try {
    return { ok: true, buf: await getFile(path) };
  } catch (e) {
    const { safeErrorCode } = await import("@/lib/contract-automation/operations");
    console.error(`[contratos/arquivo] leitura do armazenamento falhou (versionId=${ctx.versionId}, tipo=${ctx.tipo}, code=${safeErrorCode(e)})`);
    return { ok: false, res: new NextResponse("Não foi possível ler o arquivo no armazenamento agora. Tente de novo.", { status: 503, headers: { "Cache-Control": "no-store" } }) };
  }
}

export async function GET(req: NextRequest, props: { params: Promise<{ versionId: string }> }) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return new NextResponse("Não autenticado.", { status: 401 });
  if (!hasPermission(user, "contratos.baixar_contrato")) return new NextResponse("Sem permissão.", { status: 403 });
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: params.versionId }, select: { id: true, versionNumber: true, status: true, docxPath: true, docxHash: true, pdfPath: true, pdfHash: true } });
  if (!v) return new NextResponse("Não encontrado.", { status: 404 });
  const tipo = req.nextUrl.searchParams.get("tipo") ?? "pdf";
  const baixar = req.nextUrl.searchParams.get("baixar") === "1";
  let buf: Buffer;
  let mime: string;
  let nome: string;
  if (tipo === "docx" || tipo === "pdf") {
    const path = tipo === "pdf" ? v.pdfPath : v.docxPath;
    const hash = tipo === "pdf" ? v.pdfHash : v.docxHash;
    if (!path || !hash) return new NextResponse("Arquivo ainda não disponível.", { status: 404 });
    const lido = await lerArquivo(path, { versionId: v.id, tipo });
    if (!lido.ok) return lido.res;
    buf = lido.buf;
    // Integridade: nunca serve um arquivo que não confere com o hash registrado.
    if (sha(buf) !== hash) return new NextResponse("Integridade: o arquivo guardado não confere com o hash registrado.", { status: 409 });
    mime = tipo === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    nome = `contrato-v${String(v.versionNumber).padStart(3, "0")}${v.status === "APPROVED" || v.status === "SIGNED" ? "" : "-RASCUNHO"}.${tipo}`;
  } else if (tipo === "pagina") {
    const n = Number(req.nextUrl.searchParams.get("n") ?? "1");
    const a = await prisma.contractArtifact.findFirst({ where: { versionId: v.id, format: "PNG", provenance: { path: ["page"], equals: n } }, orderBy: { createdAt: "desc" } });
    if (!a) return new NextResponse("Prévia não disponível.", { status: 404 });
    const lido = await lerArquivo(a.storagePath, { versionId: v.id, tipo });
    if (!lido.ok) return lido.res;
    buf = lido.buf;
    if (sha(buf) !== a.sha256) return new NextResponse("Integridade da prévia.", { status: 409 });
    mime = "image/png";
    nome = `contrato-v${v.versionNumber}-pagina-${n}.png`;
  } else return new NextResponse("Tipo inválido.", { status: 400 });
  return new NextResponse(new Uint8Array(buf), {
    status: 200,
    headers: {
      "Content-Type": mime,
      "Content-Length": String(buf.length),
      "Content-Disposition": `${baixar ? "attachment" : "inline"}; filename="${nome}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
