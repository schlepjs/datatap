import { MySqlContainer } from "@testcontainers/mysql";
import type { StartedMySqlContainer } from "@testcontainers/mysql";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    readonly mysqlUrl: string;
  }
}

export const mysqlContainer = (...options: ReadonlyArray<string>) =>
  new MySqlContainer("mysql:8.4").withCommand([
    "--gtid-mode=ON",
    "--enforce-gtid-consistency=ON",
    "--binlog-row-metadata=FULL",
    ...options,
  ]);

export const urlOf = (container: StartedMySqlContainer) =>
  `${container.getConnectionUri(true)}?allowPublicKeyRetrieval=true`;

export const setup = async (project: TestProject) => {
  const sharedMysqlUrl = process.env["DATATAP_TEST_MYSQL_URL"];
  if (sharedMysqlUrl !== undefined && sharedMysqlUrl !== "") {
    project.provide("mysqlUrl", sharedMysqlUrl);
    return async () => {};
  }

  const container = await mysqlContainer().start();

  project.provide("mysqlUrl", urlOf(container));

  return async () => {
    await container.stop();
  };
};
