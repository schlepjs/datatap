import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    readonly databaseUrl: string;
  }
}

export const setup = async (project: TestProject) => {
  const sharedDatabaseUrl = process.env["DATATAP_TEST_DATABASE_URL"];
  if (sharedDatabaseUrl !== undefined && sharedDatabaseUrl !== "") {
    project.provide("databaseUrl", sharedDatabaseUrl);
    return async () => {};
  }

  const container = await new PostgreSqlContainer("postgres:17-alpine")
    .withCommand(["postgres", "-c", "wal_level=logical"])
    .start();

  project.provide("databaseUrl", container.getConnectionUri());

  return async () => {
    await container.stop();
  };
};
