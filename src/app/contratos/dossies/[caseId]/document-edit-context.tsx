"use client";
import { createContext, useContext, useState, type ReactNode } from "react";
const Context = createContext({ editing: false, setEditing: (_v: boolean) => {} });
export function DocumentEditingBoundary({ children }: { children: ReactNode }) {
  const [editing, setEditing] = useState(false);
  return <Context.Provider value={{ editing, setEditing }}>{children}</Context.Provider>;
}
export const useDocumentEditing = () => useContext(Context);
