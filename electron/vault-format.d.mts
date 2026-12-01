import type { VaultCategory, VaultData, VaultProfileKind } from "../src/vault/types";

export const MAX_VAULT_BYTES: number;
export const MAX_VAULT_FILE: number;
export const MAX_ALIASES: number;
export const MAX_ALIAS_LENGTH: number;
export const VAULT_CONFLICT: string;
export const vaultKinds: readonly VaultProfileKind[];
export const vaultCategories: readonly VaultCategory[];
export function emptyVault(): VaultData;
export function serializeVault(data: VaultData): string;
export function parseVault(text: string): VaultData;
export function isEncryptedBackup(text: string): boolean;
export function exportVault(data: VaultData, passphrase?: string): Promise<string>;
export function importVault(text: string, passphrase?: string): Promise<VaultData>;
