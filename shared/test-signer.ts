import type { UserActionSigner } from "document-model";
import { MemoryKeyStorage, RenownCryptoBuilder, RenownCryptoSigner } from "@renown/sdk/node";

/**
 * A signer with a fresh key; without a user, as a switchboard's own writes have.
 * Test reactors need one: new documents refuse unsigned actions.
 */
export async function createTestSigner(
  app = "switchboard",
  user?: UserActionSigner,
): Promise<RenownCryptoSigner> {
  const crypto = await new RenownCryptoBuilder()
    .withKeyPairStorage(new MemoryKeyStorage())
    .build();
  return new RenownCryptoSigner(crypto, app, user);
}
