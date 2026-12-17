import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";

/**
 * CONVERSÃO DOCX → PDF com LibreOffice headless (Etapa 4).
 *
 *  · perfil de usuário NOVO por job (nada compartilhado entre clientes),
 *    com macros desligadas e links de referência não confiáveis bloqueados;
 *  · REDE BLOQUEADA durante a conversão:
 *      - RENDER_SANDBOX=macos  → sandbox-exec nega rede IP (dev no macOS);
 *      - RENDER_SANDBOX=none   → só quando o PROCESSO já roda sem rede
 *        (contêiner "renderer" do docker-compose, network_mode: none);
 *  · tempo máximo (RENDER_TIMEOUT_MS) com SIGKILL no grupo de processos;
 *  · saída limitada (MAX_PDF_BYTES); previews por página com pdftoppm
 *    (Docker) ou só a 1ª página (fallback).
 *  · RENDER_ENGINE=fake (exige RENDER_ALLOW_FAKE=1) gera um PDF fixo, para
 *    testes de protocolo — o resultado diz engine "fake" e o Finance de
 *    produção o recusa.
 */

const SOFFICE = process.env.SOFFICE_PATH || "soffice";
const TIMEOUT = Number(process.env.RENDER_TIMEOUT_MS ?? 90_000);
const MAX_PDF = Number(process.env.MAX_PDF_BYTES ?? 25 * 1024 * 1024);
const SANDBOX = process.env.RENDER_SANDBOX ?? (platform() === "darwin" ? "macos" : "none");
const ENGINE = process.env.RENDER_ENGINE ?? "libreoffice";

const MACOS_PROFILE = "(version 1)(allow default)(deny network-outbound (remote ip))(deny network-inbound (remote ip))";

const XCU = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="UseDocumentSystemFileLocking" oor:op="fuse"><value>false</value></prop></item>
</oor:items>`;

let engineCache = null;
export function engineInfo() {
  if (engineCache) return engineCache;
  if (ENGINE === "fake") return (engineCache = { name: "fake", version: "0" });
  let version = "desconhecida";
  try {
    version = execFileSync(SOFFICE, ["--version"], { timeout: 30_000, encoding: "utf8" }).trim().split("\n").pop();
  } catch {
    /* sem soffice: /healthz mostra */
  }
  return (engineCache = { name: "libreoffice", version });
}

let fontCache = null;
/** Famílias instaladas. Linux: fc-list (exato). macOS: nomes de arquivo (aproximado). */
export function installedFonts() {
  if (fontCache) return fontCache;
  try {
    const out = execFileSync("fc-list", [":", "family"], { encoding: "utf8", timeout: 20_000 });
    const fams = new Set(out.split("\n").flatMap((l) => l.split(",")).map((s) => s.trim()).filter(Boolean));
    return (fontCache = { families: [...fams].sort(), exact: true });
  } catch {
    const dirs = ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts", join(process.env.HOME ?? "/", "Library/Fonts")];
    if (SOFFICE.includes(".app/")) dirs.push(SOFFICE.replace(/MacOS\/soffice$/, "Resources/fonts/truetype"));
    const fams = new Set();
    for (const d of dirs) {
      if (!existsSync(d)) continue;
      for (const f of readdirSync(d)) if (/\.(ttf|otf|ttc)$/i.test(f)) fams.add(f.replace(/\.(ttf|otf|ttc)$/i, "").replace(/[-_](Regular|Bold|Italic|BoldItalic|Light|Medium|Semibold).*$/i, ""));
    }
    return (fontCache = { families: [...fams].sort(), exact: false });
  }
}

/**
 * Equivalentes MÉTRICOS livres já presentes na imagem (fonts-liberation2, fonts-crosextra-carlito/caladea):
 * mesmas larguras de caractere — quebras de linha e paginação tendem a se manter; o DESENHO das letras não
 * é o original. Não substitui a fonte licenciada (26/10/2026).
 */
const METRIC_EQUIVALENT = {
  arial: "liberationsans", helvetica: "liberationsans", arialnarrow: "liberationsansnarrow",
  timesnewroman: "liberationserif", times: "liberationserif", couriernew: "liberationmono", courier: "liberationmono",
  calibri: "carlito", cambria: "caladea",
};

/** Família que o fontconfig usa no lugar de `family` (Linux). null sem fontconfig. */
export function fcMatch(family) {
  try {
    return execFileSync("fc-match", ["-f", "%{family[0]}", family], { encoding: "utf8", timeout: 10_000 }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Fontes do documento × instaladas. `missing` continua com o NOME de cada fonte ausente (compatível com o
 * Finance antigo); `substitutes` diz qual fonte o fontconfig usou e se é equivalente métrico — sem esconder
 * a ausência. `deps` permite testar sem fontconfig.
 */
export function fontReport(declared, deps = { installed: installedFonts, match: fcMatch }) {
  const inst = deps.installed();
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const set = new Set(inst.families.map(norm));
  // Arial Narrow/Arial Rounded não comprovam que Arial está instalada (nem Calibri Light ≡ Calibri).
  // Inventário aproximado do macOS continua sinalizado como tal; não oculta família ausente por prefixo.
  const missing = declared.filter((f) => !set.has(norm(f)));
  const substitutes = missing.map((family) => {
    const substitute = inst.exact ? deps.match(family) : null;
    const metricCompatible = !!substitute && METRIC_EQUIVALENT[norm(family)] === norm(substitute);
    return { family, substitute, metricCompatible };
  });
  return {
    fingerprint: createHash("sha256").update(inst.families.join("\n")).digest("hex").slice(0, 16),
    missing,
    substitutes,
    checked: inst.exact,
  };
}

function run(cmd, args, opts) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    p.stdout.on("data", () => {});
    const t = setTimeout(() => {
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {
        /* já saiu */
      }
      resolve({ code: null, timedOut: true, err });
    }, opts.timeout);
    p.on("exit", (code) => {
      clearTimeout(t);
      resolve({ code, timedOut: false, err });
    });
    p.on("error", () => {
      clearTimeout(t);
      resolve({ code: -1, timedOut: false, err: "spawn_error" });
    });
  });
}

function fakePdf() {
  const c = "BT /F1 18 Tf 72 720 Td (FAKE RENDER - nao e o documento) Tj ET";
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>", `<< /Length ${c.length} >>\nstream\n${c}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let s = "%PDF-1.4\n";
  const offs = [];
  objs.forEach((o, i) => { offs.push(s.length); s += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = s.length;
  s += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(s, "latin1");
}

export function pageCount(pdf) {
  return (pdf.toString("latin1").match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
}

function hasCmd(c) {
  try {
    execFileSync("which", [c], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Converte. Devolve {pdf, previews[{page,png}], previewMode, limitations} ou lança {code}. */
export async function convertDocx(docx, declaredFonts = []) {
  if (ENGINE === "fake") {
    if (process.env.RENDER_ALLOW_FAKE !== "1") throw Object.assign(new Error("fake"), { code: "FAKE_ENGINE_DISABLED" });
    return { pdf: fakePdf(), previews: [], previewMode: "none", limitations: ["Motor FAKE: PDF fixo de teste, não representa o documento."] };
  }
  const dir = mkdtempSync(join(tmpdir(), "b2c-render-"));
  try {
    const profile = join(dir, "profile");
    mkdirSync(join(profile, "user"), { recursive: true });
    writeFileSync(join(profile, "user", "registrymodifications.xcu"), XCU);
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "documento.docx"), docx);
    const args = ["--headless", "--invisible", "--norestore", "--nolockcheck", "--nodefault", "--nologo", "--nofirststartwizard", `-env:UserInstallation=file://${profile}`, "--convert-to", "pdf:writer_pdf_Export", "--outdir", join(dir, "out"), join(dir, "documento.docx")];
    const [cmd, argv] = SANDBOX === "macos" ? ["sandbox-exec", ["-p", MACOS_PROFILE, SOFFICE, ...args]] : [SOFFICE, args];
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, LANG: "pt_BR.UTF-8", SAL_USE_VCLPLUGIN: "svp", TMPDIR: dir };
    const r = await run(cmd, argv, { cwd: dir, env, timeout: TIMEOUT });
    if (r.timedOut) throw Object.assign(new Error("timeout"), { code: "RENDER_TIMEOUT" });
    const out = join(dir, "out", "documento.pdf");
    if (!existsSync(out)) throw Object.assign(new Error("sem saída"), { code: r.code === 0 ? "NO_OUTPUT" : "ENGINE_ERROR" });
    const pdf = readFileSync(out);
    if (pdf.length > MAX_PDF) throw Object.assign(new Error("grande"), { code: "OUTPUT_TOO_LARGE" });
    if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") throw Object.assign(new Error("inválido"), { code: "OUTPUT_INVALID" });
    const previews = [];
    let previewMode = "none";
    const limitations = [];
    if (hasCmd("pdftoppm")) {
      const pr = await run("pdftoppm", ["-png", "-r", "60", "-l", "20", out, join(dir, "out", "p")], { cwd: dir, env, timeout: 60_000 });
      if (!pr.timedOut) {
        for (const f of readdirSync(join(dir, "out")).filter((x) => /^p-\d+\.png$/.test(x)).sort()) {
          previews.push({ page: Number(/(\d+)/.exec(f)[1]), png: readFileSync(join(dir, "out", f)) });
        }
        previewMode = "pdftoppm-60dpi";
      }
    } else {
      // Sem poppler: só a 1ª página, pelo próprio LibreOffice.
      const pr = await run(cmd === "sandbox-exec" ? "sandbox-exec" : SOFFICE, cmd === "sandbox-exec" ? ["-p", MACOS_PROFILE, SOFFICE, ...args.slice(0, 8), "--convert-to", "png", "--outdir", join(dir, "out"), out] : [...args.slice(0, 8), "--convert-to", "png", "--outdir", join(dir, "out"), out], { cwd: dir, env, timeout: 60_000 });
      const png = join(dir, "out", "documento.png");
      if (!pr.timedOut && existsSync(png)) {
        previews.push({ page: 1, png: readFileSync(png) });
        previewMode = "first-page-soffice";
        limitations.push("Prévia só da 1ª página (pdftoppm indisponível neste ambiente).");
      }
    }
    const fonts = fontReport(declaredFonts);
    if (!fonts.checked) limitations.push("Conferência de fontes aproximada (sem fontconfig): confira visualmente.");
    if (fonts.missing.length) limitations.push(`Fontes do documento ausentes no worker (substituídas): ${fonts.substitutes.map((s) => (s.substitute ? `${s.family} → ${s.substitute}${s.metricCompatible ? " (mesmas métricas)" : ""}` : s.family)).join(", ")}.`);
    return { pdf, previews, previewMode, limitations, fonts };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
