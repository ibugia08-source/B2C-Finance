import { NextRequest } from "next/server";
import { handleFileDownload } from "@/app/api/arquivos/_shared/handler";

export const dynamic = "force-dynamic";

/** Download do DOCX original de um modelo de contrato (só do próprio dono). */
export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  return handleFileDownload(req, { type: "modelo", id: params.id });
}
