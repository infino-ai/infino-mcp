// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The OpenSearch backend's settings: an `opensearch+https://<cluster>`
// INFINO_MCP_URI and the credentials of the person the server acts for. A
// cluster that runs the Infino plugin serves Infino's API over its indices
// under the caller's OpenSearch roles (index permissions, document, field and
// masking rules), so every call this server makes there is made as that
// person, with their own OpenSearch credentials, and never with an Infino key.

/** The scheme prefix that selects the backend: `opensearch+https://…`. */
export const OPENSEARCH_SCHEME = /^opensearch\+(https?):\/\//i;

/** Where the cluster is and who the server calls it as. */
export interface OpenSearchTarget {
  /** The cluster's origin, plus any path a proxy puts in front of it. */
  baseUrl: string;
  /** The `authorization` header every call carries: `Basic …` or `Bearer …`. */
  authorization: string;
  /** How the person signed in, for messages: the user name, or "a bearer token". */
  caller: string;
}

/** Whether `uri` selects the OpenSearch backend. */
export const isOpenSearchUri = (uri: string): boolean => OPENSEARCH_SCHEME.test(uri);

/** The settings that sign in to a cluster, which only an opensearch+ URI reads. */
const SIGN_IN_SETTINGS = ["INFINO_OPENSEARCH_USER", "INFINO_OPENSEARCH_PASSWORD", "INFINO_OPENSEARCH_TOKEN"];

/** Why the settings in `env` cannot serve `uri`, or undefined when they can:
 * OpenSearch credentials set beside a URI that does not select the backend
 * would be ignored, and the server would open something else in their place. */
export function strayOpenSearchSettings(uri: string, env: NodeJS.ProcessEnv): string | undefined {
  if (isOpenSearchUri(uri)) return undefined;
  const set = SIGN_IN_SETTINGS.filter((name) => (env[name] ?? "").trim() !== "");
  if (set.length === 0) return undefined;
  return (
    `${set.join(" and ")} ${set.length === 1 ? "is" : "are"} set, but INFINO_MCP_URI (${shownUri(uri)}) is not ` +
    "an OpenSearch address: write it as opensearch+https://<host>:<port> to read the cluster through the " +
    "Infino plugin, or unset the INFINO_OPENSEARCH_* settings"
  );
}

/** `uri` as a message may show it: without whatever sits before an `@` in
 * its authority (a user and password), and without a query or fragment. */
export function shownUri(uri: string): string {
  const bare = uri.replace(/[?#].*$/s, "");
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(bare)?.[0] ?? "";
  const rest = bare.slice(scheme.length);
  const at = rest.lastIndexOf("@");
  return at < 0 ? bare : `${scheme}<credentials>@${rest.slice(at + 1)}`;
}

/** The hosts a plain-HTTP address may name without INFINO_MCP_ALLOW_HTTP:
 * this machine, where nothing crosses a network. */
const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** The cluster target `uri` names, signed in with the credentials in `env`.
 * Throws an Error whose message says what to set when the settings do not
 * name exactly one way to sign in, or name an Infino key, or a plain-HTTP
 * cluster on another machine that was not allowed. */
export function openSearchTarget(uri: string, env: NodeJS.ProcessEnv): OpenSearchTarget {
  const scheme = OPENSEARCH_SCHEME.exec(uri);
  if (!scheme) throw new Error(`INFINO_MCP_URI=${shownUri(uri)} is not an opensearch+https:// address`);
  let url: URL;
  try {
    url = new URL(uri.replace(OPENSEARCH_SCHEME, `${scheme[1].toLowerCase()}://`));
  } catch {
    throw new Error(
      `INFINO_MCP_URI=${shownUri(uri)} is not a valid address: write it as opensearch+https://<host>:<port>`,
    );
  }
  if (url.username || url.password) {
    throw new Error(
      "INFINO_MCP_URI carries credentials: put the user in INFINO_OPENSEARCH_USER and the password in " +
        "INFINO_OPENSEARCH_PASSWORD (or a token in INFINO_OPENSEARCH_TOKEN) instead",
    );
  }
  if (url.search || url.hash) {
    throw new Error(
      `INFINO_MCP_URI=${shownUri(uri)} has a query or fragment; name only the cluster's address`,
    );
  }
  const allowHttp = ["1", "true", "yes", "on"].includes(
    (env.INFINO_MCP_ALLOW_HTTP ?? "").trim().toLowerCase(),
  );
  if (url.protocol === "http:" && !LOOPBACK.test(url.hostname) && !allowHttp) {
    throw new Error(
      `INFINO_MCP_URI names ${url.host} over plain HTTP, which would send the OpenSearch credentials ` +
        "unencrypted: use opensearch+https://, or set INFINO_MCP_ALLOW_HTTP=1 for a cluster on a private " +
        "network with no TLS",
    );
  }
  if (env.INFINO_API_KEY?.trim()) {
    throw new Error(
      "INFINO_API_KEY is set, and an OpenSearch connection never uses an Infino key: the cluster is called " +
        "as the person, with their own OpenSearch credentials. Unset INFINO_API_KEY",
    );
  }

  const user = env.INFINO_OPENSEARCH_USER?.trim() || undefined;
  // A password is taken as written: spaces may be part of it.
  const password = env.INFINO_OPENSEARCH_PASSWORD || undefined;
  const token = env.INFINO_OPENSEARCH_TOKEN?.trim() || undefined;
  if (token && (user || password)) {
    throw new Error(
      "both INFINO_OPENSEARCH_TOKEN and INFINO_OPENSEARCH_USER/INFINO_OPENSEARCH_PASSWORD are set: set " +
        "one way to sign in, a token or a user and password",
    );
  }
  let authorization: string;
  let caller: string;
  if (token) {
    authorization = `Bearer ${token}`;
    caller = "the holder of INFINO_OPENSEARCH_TOKEN";
  } else if (user && password) {
    if (user.includes(":"))
      throw new Error("INFINO_OPENSEARCH_USER may not contain ':' (basic auth splits on it)");
    authorization = `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
    caller = user;
  } else if (user || password) {
    throw new Error(
      `INFINO_OPENSEARCH_${user ? "PASSWORD" : "USER"} is not set: basic auth takes both ` +
        "INFINO_OPENSEARCH_USER and INFINO_OPENSEARCH_PASSWORD",
    );
  } else {
    throw new Error(
      "an OpenSearch connection signs in as the person it serves: set INFINO_OPENSEARCH_USER and " +
        "INFINO_OPENSEARCH_PASSWORD, or INFINO_OPENSEARCH_TOKEN",
    );
  }

  const path = url.pathname.replace(/\/+$/, "");
  return { baseUrl: `${url.origin}${path}`, authorization, caller };
}
