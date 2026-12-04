import nacl from 'tweetnacl';
import { PairCryptoError } from './crypto';

/** 配对换钥（NaCl box，Curve25519-XSalsa20-Poly1305）：仅配对握手时使用，与日常 WebCrypto 业务帧解耦。 */

const CONTENT_KEY_LEN = 32;

export interface PairKeypair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/** Electron 侧生成一次性 box 密钥对，公钥进 QR，私钥留本地解开 boxedKey */
export function generatePairKeypair(): PairKeypair {
  return nacl.box.keyPair();
}

/** 手机侧生成 32 字节 contentKey */
export function generateContentKey(): Uint8Array {
  return nacl.randomBytes(CONTENT_KEY_LEN);
}

export interface BoxedContentKey {
  /** 发送方一次性公钥，接收方据此解 box */
  ephPublicKey: Uint8Array;
  nonce: Uint8Array;
  boxed: Uint8Array;
}

/** 手机用 Electron 公钥把 contentKey box 起来（发送方用一次性 ephemeral 密钥对） */
export function boxContentKey(
  contentKey: Uint8Array,
  recipientPublicKey: Uint8Array
): BoxedContentKey {
  const eph = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const boxed = nacl.box(contentKey, nonce, recipientPublicKey, eph.secretKey);
  return { ephPublicKey: eph.publicKey, nonce, boxed };
}

/** Electron 用留存的私钥解开 boxedKey，拿到与手机同一把 contentKey */
export function openBoxedContentKey(
  boxed: BoxedContentKey,
  recipientSecretKey: Uint8Array
): Uint8Array {
  const out = nacl.box.open(boxed.boxed, boxed.nonce, boxed.ephPublicKey, recipientSecretKey);
  if (!out) throw new PairCryptoError('unbox failed: wrong key or tampered payload');
  return out;
}
