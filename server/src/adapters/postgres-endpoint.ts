import type { ConnectionOptions } from "node:tls";
import { LOOPBACK_HOSTS } from "../constants";

/** One login at one server; the database is named apart, since most of them are made here. */
export interface Endpoint {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly isPlaintext: boolean;
  /** A CA the server is verified against; `null` uses the system's roots. */
  readonly caFile: string | null;
  readonly ca: string | null;
}

export interface EndpointSettings {
  readonly caFile: string | null;
  readonly ca: string | null;
  /** Hosts reached without TLS besides loopback, for a private network only. */
  readonly plaintextHosts: readonly string[];
}

const DEFAULT_PORT = 5432;
const POSTGRES_PROTOCOLS: readonly string[] = ["postgres:", "postgresql:"];

/** Reads a `postgres://` URL, or `null` when it is not one. A query is refused: `sslmode` in it could turn verification off without a word. */
export function readPostgresUrl(text: string) {
  const url = URL.parse(text);
  if (url === null || !POSTGRES_PROTOCOLS.includes(url.protocol)) return null;
  if (url.search !== "" || url.hash !== "") return null;
  try {
    const parts = {
      host: url.hostname.toLowerCase(),
      port: url.port === "" ? DEFAULT_PORT : Number(url.port),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.slice(1)),
    };
    const texts = [parts.host, parts.user, parts.password, parts.database];
    const isComplete = parts.host !== "" && parts.user !== "";
    const isPlain = texts.every((part) => !part.includes("\0"));
    return isComplete && parts.database !== "" && isPlain ? parts : null;
  } catch {
    return null;
  }
}

export const bareHost = (host: string): string => host.replace(/^\[|\]$/g, "");

export function endpointOf(text: string, settings: EndpointSettings) {
  const parts = readPostgresUrl(text);
  if (parts === null) {
    throw new Error(
      "a database URL is not postgres://user:password@host:port/database, without a query",
    );
  }
  const { database, host, ...login } = parts;
  const endpoint: Endpoint = {
    ...login,
    host: bareHost(host),
    isPlaintext:
      LOOPBACK_HOSTS.includes(host) || settings.plaintextHosts.includes(host),
    ca: settings.ca,
    caFile: settings.caFile,
  };
  return { endpoint, database };
}

export function tlsOf(endpoint: Endpoint): ConnectionOptions | false {
  if (endpoint.isPlaintext) return false;
  return {
    rejectUnauthorized: true,
    servername: endpoint.host,
    ca: endpoint.ca ?? undefined,
  };
}
