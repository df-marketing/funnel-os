export type ClientUserDecision =
  | { kind: "allow"; alreadyAssigned: boolean }
  | { kind: "staff-conflict" }
  | { kind: "client-conflict" };

export function decideClientUser(input: {
  userExists: boolean;
  isStaff: boolean;
  clientIds: readonly string[];
  requestedClientId: string;
}): ClientUserDecision {
  if (!input.userExists) return { kind: "allow", alreadyAssigned: false };
  if (input.isStaff) return { kind: "staff-conflict" };

  const unrelated = input.clientIds.some((clientId) => clientId !== input.requestedClientId);
  if (unrelated) return { kind: "client-conflict" };

  return {
    kind: "allow",
    alreadyAssigned: input.clientIds.includes(input.requestedClientId),
  };
}

export function magicLinkFields(actionLink: string | null | undefined, errorMessage: string | null | undefined) {
  if (errorMessage) return { signInLink: null, linkError: errorMessage };
  if (!actionLink) {
    return {
      signInLink: null,
      linkError: "Supabase did not return a magic sign-in link",
    };
  }
  return { signInLink: actionLink, linkError: null };
}
