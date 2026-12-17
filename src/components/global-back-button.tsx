"use client";
import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { Button } from "./ui/button";
import { backTarget, recordVisit } from "@/lib/navigation/back-navigation";

export function GlobalBackButton() {
  const path = usePathname() ?? "/dashboard", query = useSearchParams()?.toString() ?? "", router = useRouter();
  const here = path + (query ? `?${query}` : "");
  const [trail, setTrail] = useState<string[]>([]), [moving, setMoving] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => { setTrail((t) => recordVisit(t, here)); inFlight.current = false; setMoving(false); }, [here]);
  const target = backTarget(trail, here);
  const go = () => {
    if (inFlight.current || target === here) return;
    // O editor pode impedir a saída enquanto há texto não salvo. Nenhuma decisão é descartada aqui.
    if (!window.dispatchEvent(new Event("b2c:before-back", { cancelable: true }))) return;
    inFlight.current = true; setMoving(true);
    const visits = recordVisit(trail, here);
    setTrail(visits.length > 1 ? visits.slice(0, -1) : [target]);
    // Destino sempre interno. Não usa o histórico externo do navegador (e não volta a um POST).
    router.replace(target, { scroll: true });
  };
  return <div className="mb-3 print:hidden" data-testid="voltar-global"><Button type="button" variant="ghost" size="sm" disabled={moving || target === here} onClick={go} aria-label="Voltar"><ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />Voltar</Button></div>;
}
