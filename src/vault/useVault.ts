import { useEffect, useState } from "react";
import { vaultStore } from "./store";
import type { VaultBridge } from "./types";

export function vaultError(error: unknown) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")
    : "Couldn't access saved information.";
}

export function useVault<T>(read: (store: VaultBridge) => Promise<T>, version = 0) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const store = vaultStore();
    let generation = 0;
    function refresh() {
      const current = ++generation;
      void read(store).then(next => {
        if (current !== generation) return;
        setValue(next);
        setError("");
      }, cause => {
        if (current !== generation) return;
        setValue(null);
        setError(vaultError(cause));
      });
    }
    const unsubscribe = store.onChanged(refresh);
    refresh();
    return () => { generation++; unsubscribe(); };
  }, [read, version]);
  return { value, error };
}
