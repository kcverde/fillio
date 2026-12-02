export type VaultProfileKind = "personal" | "business" | "family" | "custom";
export type VaultCategory = "identity" | "contact" | "address" | "work" | "ids" | "financial" | "medical" | "dates" | "notes" | "custom";

export interface VaultProfile {
  id: string;
  name: string;
  kind: VaultProfileKind;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface VaultEntry {
  id: string;
  profileId: string;
  category: VaultCategory;
  key: string;
  label: string;
  value: string;
  aliases: string[];
  sensitive: boolean;
  source: "manual" | "captured" | "imported";
  updatedAt: number;
  lastUsedAt?: number;
}

export interface VaultData {
  version: 1;
  profiles: VaultProfile[];
  entries: VaultEntry[];
}

export interface VaultStatus {
  revision: string;
  backend: "os" | "passphrase" | "browser" | "unavailable" | "unreadable" | "unchecked";
  encrypted: boolean;
  locked: boolean;
  exists: boolean;
  profileCount: number | null;
  entryCount: number | null;
}

export interface VaultSnapshot {
  status: VaultStatus;
  data: VaultData | null;
}

export interface VaultBridge {
  status(): Promise<VaultStatus>;
  load(): Promise<VaultSnapshot>;
  save(data: VaultData, revision: string): Promise<void>;
  unlock(passphrase: string | null, revision: string): Promise<void>;
  export(revision: string, passphrase?: string): Promise<string>;
  import(text: string, revision: string, passphrase?: string): Promise<void>;
  clear(revision: string): Promise<void>;
  onChanged(callback: () => void): () => void;
}
