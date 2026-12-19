export type LibraryOrigin = "local" | "linked" | "managed" | "registered";

export interface LibraryRef {
  /** Stable lookup key within the query. */
  id: string;
  /** Registered label used in citations. */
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
