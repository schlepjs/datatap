export type ColumnDrift =
  | { readonly kind: "missing"; readonly column: string }
  | {
      readonly kind: "wrong-type";
      readonly column: string;
      readonly found: string;
      readonly needed: string;
    };

export type ObservedTable =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly drift: ReadonlyArray<ColumnDrift> }
  | { readonly kind: "in-state" };
