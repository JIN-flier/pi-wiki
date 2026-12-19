/**
 * Libraries: the vaults one question may be answered from.
 *
 * A project has at most one vault of its own and any number of vaults it links
 * to from `<config-dir>/pi-wiki.json`. A linked vault is read-only by
 * construction: nothing in the read path holds a writer for it, so there is no
 * flag to forget and no mode to downgrade.
 */
export type LibraryOrigin = "local" | "linked" | "managed" | "registered";

export interface LibraryRef {
  /** "local" for the project vault, else the label. */
  id: string;
  /** Citation name. `basename(root)` unless the config sets one. */
  label: string;
  /** Absolute. */
  root: string;
  origin: LibraryOrigin;
}

export type LibraryIssueCode =
  | "CONFIG_UNREADABLE"
  | "CONFIG_INVALID"
  | "UNTRUSTED_PROJECT"
  | "AMBIGUOUS_ENTITY"
  | "PATH_MISSING"
  | "NOT_A_VAULT"
  | "SCHEMA_INCOMPATIBLE"
  | "DUPLICATE"
  | "INDEX_MISSING"
  | "INDEX_UNUSABLE";

/** One reason a library was skipped. A skipped library is named, never silent. */
export interface LibraryIssue {
  root: string;
  code: LibraryIssueCode;
  message: string;
}

export interface LibrarySet {
  local: LibraryRef | null;
  linked: LibraryRef[];
  issues: LibraryIssue[];
}
