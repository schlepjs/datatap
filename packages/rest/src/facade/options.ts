import {
  nonNegativeFinite,
  positiveFinite,
  requireNumber,
  safeIntegerAtLeast,
} from "@datatap/core/internal";
import { Predicate } from "effect";

import type { Auth } from "../auth.ts";
import { fetchProblem, redacted } from "../client.ts";
import type { RestOptions } from "../types.ts";

const CREDENTIAL_MODES: ReadonlySet<string> = new Set(["basic", "body"]);

const RESERVED_TOKEN_FIELDS = new Set(["grant_type", "scope", "client_id", "client_secret"]);

export const requireNonEmpty = (label: string, value: string) => {
  if (!(Predicate.isString(value) && value.length > 0)) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
};

const validateAuth = (auth: Auth | undefined) => {
  if (auth?.type !== "oauth2-client-credentials") {
    return;
  }

  if (!URL.canParse(auth.tokenUrl)) {
    throw new TypeError(`auth.tokenUrl must be an absolute URL, got "${auth.tokenUrl}".`);
  }

  const tokenUrl = new URL(auth.tokenUrl);
  const problem = fetchProblem(tokenUrl);

  if (problem !== undefined) {
    throw new TypeError(`auth.tokenUrl ${problem}: ${redacted(tokenUrl)}`);
  }

  requireNonEmpty("auth.clientId", auth.clientId);
  requireNonEmpty("auth.clientSecret", auth.clientSecret);

  if (auth.credentials !== undefined && !CREDENTIAL_MODES.has(auth.credentials)) {
    throw new TypeError(
      `auth.credentials must be "basic" or "body", got ${JSON.stringify(auth.credentials)}.`,
    );
  }

  const reserved = Object.keys(auth.params ?? {}).find((name) => RESERVED_TOKEN_FIELDS.has(name));

  if (reserved !== undefined) {
    throw new TypeError(
      `auth.params must not set "${reserved}", which datatap sets from the other auth options.`,
    );
  }
};

export const validateOptions = (options: RestOptions, urlLabel: string) => {
  if (!URL.canParse(options.baseUrl)) {
    throw new TypeError(`${urlLabel} must be an absolute URL, got "${options.baseUrl}".`);
  }

  const problem = fetchProblem(new URL(options.baseUrl));

  if (problem !== undefined) {
    throw new TypeError(`${urlLabel} ${problem}: ${redacted(new URL(options.baseUrl))}`);
  }

  validateAuth(options.auth);
  requireNumber("concurrency", options.concurrency, safeIntegerAtLeast(1));
  requireNumber("requestsPerSecond", options.requestsPerSecond, positiveFinite());
  requireNumber("retry.maxRetries", options.retry?.maxRetries, safeIntegerAtLeast(0));
  requireNumber("retry.baseDelayMs", options.retry?.baseDelayMs, nonNegativeFinite());
  requireNumber("retry.maxDelayMs", options.retry?.maxDelayMs, nonNegativeFinite());
};
