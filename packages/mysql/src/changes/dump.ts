import { DescribedError } from "@datatap/core";
import { DriverError } from "@datatap/core/internal";
import { Effect, Predicate } from "effect";

import type { GtidSet } from "./gtid.ts";
import { dumpRequest, PACKET_HEADER } from "./request.ts";
import type { Outgoing } from "./request.ts";

interface Packet {
  readonly buffer: Buffer;
  readonly start: number;
  readonly end: number;
  readonly isError: () => boolean;
  readonly isEOF: () => boolean;
  readonly asError: (encoding: string) => Error;
}

interface Command {
  readonly execute: (packet: Packet, link: Link) => boolean;
  readonly onResult: (cause: unknown) => void;
}

interface BinlogConnection {
  addCommand(command: Command): void;
}

interface Link {
  readonly clientEncoding: string;
  _resetSequenceId(): void;
  writePacket(packet: Outgoing): void;
}

const STATUS_BYTES = 1;

const isBinlogConnection = (connection: unknown): connection is BinlogConnection =>
  Predicate.hasProperty(connection, "addCommand") && Predicate.isFunction(connection.addCommand);

const driverError = (cause: unknown) => Effect.fail(new DriverError({ cause }));

export const dumpBinlog = (
  connection: unknown,
  request: { readonly serverId: number; readonly set: GtidSet },
  push: (event: Buffer) => boolean,
) =>
  Effect.callback<void, DriverError>((resume) => {
    if (!isBinlogConnection(connection)) {
      resume(
        driverError(
          new DescribedError({
            message:
              "This version of mysql2 has no addCommand, which datatap needs to read the binary log. Install mysql2 3.",
          }),
        ),
      );

      return;
    }

    let sent = false;
    let settled = false;
    const settle = (outcome: Effect.Effect<void, DriverError>) => {
      if (!settled) {
        settled = true;
        resume(outcome);
      }
    };
    const receive = (packet: Packet, link: Link) => {
      if (packet.isError()) {
        settle(driverError(packet.asError(link.clientEncoding)));
      } else if (
        packet.isEOF() ||
        push(packet.buffer.subarray(packet.start + PACKET_HEADER + STATUS_BYTES, packet.end))
      ) {
        settle(Effect.void);
      }
    };

    connection.addCommand({
      execute: (packet, link) => {
        if (!sent) {
          sent = true;
          link._resetSequenceId();
          link.writePacket(dumpRequest(request.serverId, request.set));
        } else if (!settled) {
          try {
            receive(packet, link);
          } catch (error) {
            settle(driverError(error));
          }
        }

        return false;
      },
      onResult: (cause) => {
        settle(driverError(cause));
      },
    });
  });
