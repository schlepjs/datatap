import { decimalOf, integerOf, isoTimestamptz } from "@datatap/sql";
import type { SourceValue } from "@datatap/sql";

type Parser = (text: string) => SourceValue;

const asText: Parser = (text) => text;

export const PARSERS: ReadonlyMap<string, Parser> = new Map<string, Parser>([
  ["SHORT", Number],
  ["LONG", Number],
  ["INT24", Number],
  ["YEAR", Number],
  ["FLOAT", Number],
  ["DOUBLE", Number],
  ["LONGLONG", (text) => integerOf(BigInt(text))],
  ["DECIMAL", decimalOf],
  ["NEWDECIMAL", decimalOf],
  ["TIMESTAMP", (text) => isoTimestamptz(`${text}+00`)],
  ["DATETIME", asText],
  ["DATE", asText],
  ["TIME", asText],
]);
