"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { choosePreferencePersistence, clearPreferences, preferencesAllowed } from "@/lib/privacy/browser-preferences";

export function BrowserPrivacyControls() {
  const [enabled, setEnabled] = useState(false);
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => { setEnabled(preferencesAllowed()); setReady(true); }, []);
  return <div className="mt-4 space-y-2 border-t pt-4">
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={enabled} disabled={!ready} onChange={(e) => {
        const value = e.target.checked;
        if (choosePreferencePersistence(value)) { setEnabled(value); setNotice(value ? "As próximas escolhas serão lembradas neste navegador por até 180 dias." : "Preferências salvas removidas. As escolhas continuam disponíveis durante esta navegação."); }
        else setNotice("O navegador bloqueou o armazenamento. As escolhas continuam disponíveis sem gravação permanente.");
      }} />
      Lembrar preferências neste navegador
    </label>
    <p className="text-sm text-muted-foreground">Opcional: tema, colunas, agrupamento e períodos recentes. Não altera o login nem os dados dos clientes e contratos.</p>
    <Button type="button" variant="outline" disabled={!ready} onClick={() => { clearPreferences(); setNotice("Preferências salvas removidas. Recarregue para restaurar a aparência padrão, depois de salvar alterações em aberto."); }}>Limpar preferências salvas</Button>
    {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
  </div>;
}
