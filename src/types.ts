export interface Profile {
  id: string;
  name: string;
  /** Full base URL including any path prefix, for example https://host/code */
  url: string;
  /** Optional additional path prefix. Usually empty. */
  basePath?: string;
  verifyTls?: boolean;
  defaultPath?: string;
  /**
   * code-server embeds its own git commit into product.json. A stock VS Code
   * desktop client therefore always fails the handshake commit check. When
   * enabled, the bridge replaces the commit in the client connectionType
   * message with the value reported by code-server's /version endpoint.
   */
  compatMode?: boolean;
  /** Set only after the user explicitly accepted compatibility mode. */
  compatModeConfirmed?: boolean;
}

export interface ForwardRule {
  id: string;
  profileId: string;
  remotePort: number;
  localPort: number;
  label?: string;
}

export interface VersionPolicy {
  strict: "strict";
  ask: "ask";
  compat: "compat";
}
