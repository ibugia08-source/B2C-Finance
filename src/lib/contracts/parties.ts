import { documentTypeOf, isValidCnpj, isValidCpf, isValidDocument, onlyDigits, type FiscalDocumentType } from "./documents";

/**
 * PARTES DO CONTRATO — empresa contratante e representante SEPARADOS
 * (Etapa 1). Nome fantasia ≠ razão social ≠ nome de quem assina; CNPJ da
 * empresa ≠ CPF do representante. Nada aqui é inferido de um campo genérico.
 */

export type CompanyParty = {
  tradeName: string;
  legalName: string;
  /** Só dígitos. CNPJ, ou CPF quando o contratante é pessoa física. */
  documentNumber: string;
  email: string;
  phone: string;
  address: string;
  postalCode: string;
  city: string;
  state: string;
  segment: string;
};

export type RepresentativeParty = {
  name: string;
  /** Só dígitos. Nunca copiado do documento da empresa. */
  cpf: string;
  email: string;
  phone: string;
  /** Qualidade / cargo (sócio administrador, procurador…). */
  role: string;
};

export type ContractParties = {
  company: CompanyParty;
  representative: RepresentativeParty;
};

/** Cadastro do cliente como chega do banco (subset usado nos contratos). */
export type PartySourceClient = {
  name: string;
  legalName: string | null;
  document: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  legalRepresentative: string | null;
  city: string | null;
  state: string | null;
  segment?: string | null;
};

export function emptyParties(): ContractParties {
  return {
    company: { tradeName: "", legalName: "", documentNumber: "", email: "", phone: "", address: "", postalCode: "", city: "", state: "", segment: "" },
    representative: { name: "", cpf: "", email: "", phone: "", role: "" },
  };
}

/**
 * Partes iniciais a partir do cadastro do cliente. O representante só herda o
 * NOME (`legalRepresentative`); CPF, e-mail de assinatura e cargo começam
 * vazios — o cadastro não tem esses dados, e o documento do cliente é da
 * empresa.
 */
export function partiesFromClient(client: PartySourceClient | null): ContractParties {
  const p = emptyParties();
  if (!client) return p;
  p.company = {
    tradeName: client.name ?? "",
    legalName: client.legalName ?? "",
    documentNumber: onlyDigits(client.document),
    email: client.email ?? "",
    phone: client.phone ?? "",
    address: client.address ?? "",
    postalCode: "",
    city: client.city ?? "",
    state: client.state ?? "",
    segment: client.segment ?? "",
  };
  p.representative.name = client.legalRepresentative ?? "";
  return p;
}

export type PartyIssue = { code: string; severity: "BLOCKER" | "WARNING"; field: string; message: string };

/** Conferência mínima das partes antes de gerar (dígitos; não prova poderes). */
export function validateParties(p: ContractParties): PartyIssue[] {
  const out: PartyIssue[] = [];
  const doc = onlyDigits(p.company.documentNumber);
  const cpf = onlyDigits(p.representative.cpf);
  if (!p.company.legalName.trim() && !p.company.tradeName.trim()) {
    out.push({ code: "COMPANY_NAME_MISSING", severity: "BLOCKER", field: "company.legalName", message: "Informe a razão social ou o nome da empresa." });
  }
  if (doc && !isValidDocument(doc)) {
    out.push({ code: "COMPANY_DOCUMENT_INVALID", severity: "BLOCKER", field: "company.documentNumber", message: "CNPJ/CPF da empresa com dígitos inválidos." });
  }
  if (cpf) {
    if (!isValidCpf(cpf)) {
      out.push({
        code: isValidCnpj(cpf) ? "REPRESENTATIVE_CPF_IS_CNPJ" : "REPRESENTATIVE_CPF_INVALID",
        severity: "BLOCKER",
        field: "representative.cpf",
        message: isValidCnpj(cpf)
          ? "O CPF do representante recebeu um CNPJ — informe o CPF da pessoa que assina."
          : "CPF do representante com dígitos inválidos.",
      });
    } else if (cpf === doc && documentTypeOf(doc) === "CPF") {
      out.push({
        code: "REPRESENTATIVE_SAME_AS_COMPANY",
        severity: "WARNING",
        field: "representative.cpf",
        message: "O CPF do representante é o mesmo documento do contratante. Confirme que é pessoa física assinando por si.",
      });
    }
  }
  if (p.representative.name.trim() && p.representative.name.trim() === p.company.legalName.trim()) {
    out.push({
      code: "REPRESENTATIVE_NAME_IS_COMPANY",
      severity: "WARNING",
      field: "representative.name",
      message: "O nome do representante é igual à razão social. Confirme o nome da pessoa que assina.",
    });
  }
  return out;
}

export function companyDocumentType(p: ContractParties): FiscalDocumentType | null {
  return documentTypeOf(p.company.documentNumber);
}
