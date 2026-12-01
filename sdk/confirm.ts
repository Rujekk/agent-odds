/**
 * HTTP-polling transaction confirmation.
 *
 * web3.js `Connection.confirmTransaction` relies on a websocket
 * signature subscription; in sandboxed environments where websockets
 * cannot pass the egress proxy it times out even for transactions
 * that finalized seconds earlier. This helper confirms by polling
 * `getSignatureStatuses` over plain HTTP instead — slower, but it
 * works everywhere HTTP RPC works.
 */
import { Connection } from "@solana/web3.js";

export interface SignatureStatusLite {
  slot: number;
  err: unknown;
  confirmationStatus?: string;
}

export async function pollConfirmSignature(
  connection: Connection,
  signature: string,
  timeoutMs = 120_000,
  pollMs = 2500
): Promise<SignatureStatusLite> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });
      const st = res.value[0];
      if (st) {
        if (st.err) return { slot: st.slot, err: st.err };
        if (
          st.confirmationStatus === "confirmed" ||
          st.confirmationStatus === "finalized"
        ) {
          return { slot: st.slot, err: null, confirmationStatus: st.confirmationStatus };
        }
      }
    } catch (e) {
      // Public RPC rate limits (429) are transient — keep polling.
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(
    `pollConfirmSignature: ${signature} not confirmed within ${timeoutMs}ms` +
      (lastErr ? ` (last RPC error: ${String(lastErr).slice(0, 120)})` : "")
  );
}

/**
 * Replace a Connection's confirmTransaction with the polling version
 * (handles both the string-signature and strategy-object call shapes
 * used by Anchor's provider). Idempotent per connection instance.
 */
export function patchConnectionConfirm(connection: Connection): void {
  const conn = connection as unknown as Record<string, unknown>;
  if (conn.__pollConfirmPatched) return;
  conn.__pollConfirmPatched = true;
  conn.confirmTransaction = async (
    strategy: string | { signature: string },
    _commitment?: string
  ) => {
    const signature =
      typeof strategy === "string" ? strategy : strategy.signature;
    const st = await pollConfirmSignature(connection, signature);
    return { context: { slot: st.slot }, value: { err: st.err } };
  };
}
