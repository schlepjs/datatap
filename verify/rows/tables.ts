export const SNAPSHOT_TABLES = ["customers", "orders", "notes", "events"];

export const keyedById = (table: string) => table === "customers" || table === "events";
