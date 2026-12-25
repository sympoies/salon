import { createContext, useContext, type ReactNode } from "react";

/**
 * The account identity (an email, or an identity label) a host chooses to reveal for a
 * Usage account, looked up by provider and account name. A host supplies it only to a
 * viewer that may see identities; the default reveals none, so cards show the account
 * name alone. An empty string means no identity.
 */
export type AccountIdentityLookup = (provider: string, account: string) => string | null | undefined;

const Context = createContext<AccountIdentityLookup>(() => null);

export function AccountIdentitiesProvider({ lookup, children }: { readonly lookup: AccountIdentityLookup; readonly children?: ReactNode }) {
  return <Context.Provider value={lookup}>{children}</Context.Provider>;
}

export function useAccountIdentity(provider: string, account: string | null): string | null {
  const lookup = useContext(Context);
  return account ? lookup(provider, account) || null : null;
}
