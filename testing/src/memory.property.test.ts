import { memory } from "@datatap/core";

import { describeDestinationContract } from "./contract.ts";

describeDestinationContract({
  name: "memory",
  supportsMerge: true,
  supportsDelete: true,
  supportsDrift: true,
  create: async () => {
    const destination = memory();

    return {
      destination,
      readRows: async (table) => destination.rows(table),
      dropTable: async (table) => {
        destination.dropTable(table);
      },
      dropState: async (table) => {
        destination.dropState(table);
      },
    };
  },
});
