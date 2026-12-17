"use client";
import { useEffect } from "react";
import { clearAllPendingChats } from "@/lib/privacy/pending-chat";

/** Não deixa texto de uma conta disponível na próxima sessão desta aba. */
export function PrivacySession({ userId }: { userId: string | null }) {
  useEffect(() => {
    try {
      const key = "b2c:chat-session-owner";
      if (!userId || sessionStorage.getItem(key) !== userId) clearAllPendingChats();
      if (userId) sessionStorage.setItem(key, userId); else sessionStorage.removeItem(key);
    } catch { /* o chat também valida o dono ao ler */ }
  }, [userId]);
  return null;
}
