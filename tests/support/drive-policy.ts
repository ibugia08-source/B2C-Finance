import { afterAll, beforeAll } from "vitest";
import { CONTRACT_DRIVE_ARCHIVE_ENV } from "@/lib/contract-integrations/drive-policy";

/**
 * MODO EXPLICITAMENTE LIGADO do arquivamento de contratos no Drive (drive-policy, 25/10/2026).
 * O padrão é DESLIGADO; os blocos que chamam isto testam o comportamento do Drive quando alguém o
 * liga de propósito — não são a regressão do fluxo padrão (coberto em contratos-drive-desligado).
 */
export function driveLigadoExplicitamente() {
  let antes: string | undefined;
  beforeAll(() => {
    antes = process.env[CONTRACT_DRIVE_ARCHIVE_ENV];
    process.env[CONTRACT_DRIVE_ARCHIVE_ENV] = "true";
  });
  afterAll(() => {
    if (antes === undefined) delete process.env[CONTRACT_DRIVE_ARCHIVE_ENV];
    else process.env[CONTRACT_DRIVE_ARCHIVE_ENV] = antes;
  });
}
