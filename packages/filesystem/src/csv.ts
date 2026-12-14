type State = "start" | "plain" | "quoted" | "quote";

export type CsvRecord = ReadonlyArray<string>;

export interface CsvParser {
  readonly write: (text: string) => ReadonlyArray<CsvRecord>;
  readonly end: () => {
    readonly records: ReadonlyArray<CsvRecord>;
    readonly unterminated: boolean;
  };
}

const QUOTE = '"';
const QUOTE_CODE = 34;
const CR_CODE = 13;
const LF_CODE = 10;

export const csvParser = (delimiter: string): CsvParser => {
  const delimiterCode = delimiter.charCodeAt(0);
  let state: State = "start";
  let field = "";
  let fields: Array<string> = [];
  let content = false;
  let records: Array<CsvRecord> = [];

  const endField = () => {
    fields.push(field);
    field = "";
    state = "start";
  };

  const endRecord = () => {
    if (content) {
      endField();
      records.push(fields);
    }

    field = "";
    fields = [];
    content = false;
    state = "start";
  };

  const take = () => {
    const taken = records;
    records = [];

    return taken;
  };

  return {
    write: (text) => {
      const length = text.length;
      let index = 0;

      while (index < length) {
        if (state === "quoted") {
          const nextQuote = text.indexOf(QUOTE, index);

          if (nextQuote === -1) {
            field += index === 0 ? text : text.slice(index);
            break;
          }

          if (nextQuote > index) {
            field += text.slice(index, nextQuote);
          }

          state = "quote";
          index = nextQuote + 1;
          continue;
        }

        const code = text.charCodeAt(index);

        if (state === "quote" && code === QUOTE_CODE) {
          field += QUOTE;
          state = "quoted";
          index += 1;
          continue;
        }

        if (code === CR_CODE || code === LF_CODE) {
          endRecord();
          index += 1;
          continue;
        }

        content = true;

        if (code === delimiterCode) {
          endField();
          index += 1;
          continue;
        }

        if (code === QUOTE_CODE && state === "start") {
          state = "quoted";
          index += 1;
          continue;
        }

        const start = index;
        index += 1;

        while (index < length) {
          const next = text.charCodeAt(index);

          if (next === delimiterCode || next === CR_CODE || next === LF_CODE) {
            break;
          }

          index += 1;
        }

        field += text.slice(start, index);
        state = "plain";
      }

      return take();
    },
    end: () => {
      const unterminated = state === "quoted";
      endRecord();

      return { records: take(), unterminated };
    },
  };
};

const INTEGER = /^(?:0|-?[1-9]\d*)$/;

export const cellValue = (cell: string | undefined, asNumber: boolean) => {
  if (cell === undefined || cell === "") {
    return null;
  }

  if (!asNumber) {
    return cell;
  }

  const parsed = Number(cell);

  if (Number.isFinite(parsed) && String(parsed) === cell) {
    return parsed;
  }

  return INTEGER.test(cell) ? BigInt(cell) : cell;
};
