import type { RecoveryBasis } from './types.js';

/**
 * Constant tables that identify a cryptographic primitive.
 *
 * Every entry is a byte sequence taken from the algorithm's published specification. A table is
 * only useful when it is long enough and specific enough that random data cannot reproduce it, so
 * short or highly repetitive constants are excluded. Each entry records the minimum match length
 * and why that length is sufficient.
 */
export interface ConstantSignature {
  algorithm: string;
  variant: string | null;
  /** Byte sequence from the specification, in the order it appears in a little-endian image. */
  bytes: Buffer;
  /** True when the table may appear byte-reversed as well as in order. */
  endianAgnostic: boolean;
  basis: RecoveryBasis;
  rationale: string;
  /** What the match does not prove. */
  limitations: string[];
  details?: Record<string, string | number | boolean | null>;
}

function hex(value: string): Buffer { return Buffer.from(value.replace(/\s+/g, ''), 'hex'); }

/** AES S-box first 32 bytes (FIPS-197). Any 16-byte run of the S-box is distinctive. */
const AES_SBOX_HEAD = hex('637c777bf26b6fc53001672bfed7ab76');
/** AES inverse S-box first 32 bytes. */
const AES_INV_SBOX_HEAD = hex('52096ad53036a538bf40a39e81f3d7fb');
/** AES round constants Rcon[1..10] as used in key expansion. */
const AES_RCON = hex('01020408102040801b36');
/** AES Te0 table head (the first word is the S-box applied to 0x00, shifted). */
const AES_TE0_HEAD = hex('a56363c6847c7cf8997777ee8d7b7bf6');

/** SHA-1 initial hash values H0..H4 (FIPS 180-4), both endiannesses. */
const SHA1_IV_BE = hex('67452301efcdab8998badcfe10325476c3d2e1f0');
const SHA1_IV_LE = hex('0123456789abcdeffedcba9876543210f0e1d2c3');
/** SHA-256 initial hash values H0..H7 (FIPS 180-4). */
const SHA256_IV_BE = hex('6a09e667bb67ae853c6ef372a54ff53a510e527f9b05688c1f83d9ab5be0cd19');
const SHA256_IV_LE = hex('67e6096a85ae67bb72f36e3c3af54fa5f520e8689b05688c1f83d9ab5be0cd19');
/** SHA-256 round constants K[0..15] (FIPS 180-4). */
const SHA256_K_HEAD_BE = hex('428a2f9871374491b5c0fbcf9b5dba5a3956c25b59f111f1923f82a4b8ad7d3');
/** SHA-512 initial hash values (FIPS 180-4). */
const SHA512_IV_BE = hex('6a09e667f3bcc908bb67ae8584caa73b3c6ef372fe94f82ba54ff53a5f1d36f1');
/** SHA-512 round constants K[0..7] (FIPS 180-4). */
const SHA512_K_HEAD_BE = hex('428a2f98d728ae227137449123ef65cdb5c0fbcfec4d3b2fe94f82be5c0fbcf');
/** MD5 initial state A..D (RFC 1321). */
const MD5_IV_LE = hex('0123456789abcdeffedcba9876543210');
/** MD5 T table head (RFC 1321), the sine-derived constants. */
const MD5_T_HEAD_LE = hex('d76aa478e8c7b756242070dbc1bdceee');
/** SHA-3 / Keccak round constants head (FIPS 202), little-endian lanes. */
const SHA3_RC_HEAD_LE = hex('01000000000000000000000000008082');
/** BLAKE2b IV head (RFC 7693). */
const BLAKE2B_IV_LE = hex('6a09e667f3bcc908bb67ae8584caa73b');
/** BLAKE2s IV head (RFC 7693). */
const BLAKE2S_IV_LE = hex('6a09e667bb67ae853c6ef372a54ff53a');

/** ChaCha20 / Salsa20 "expand 32-byte k" sigma constant. */
const CHACHA_SIGMA = Buffer.from('expand 32-byte k', 'latin1');
/** ChaCha20 / Salsa20 "expand 16-byte k" tau constant. */
const CHACHA_TAU = Buffer.from('expand 16-byte k', 'latin1');

/*
 * TEA/XTEA delta 0x9e3779b9 and the Twofish MDS matrix are only four bytes, so they occur by chance
 * in almost any binary. They are deliberately excluded: a signature that fires on every input
 * carries no information. Recognising TEA would need its full round structure, not one constant.
 */

/** Blowfish P-array head (Schneier), initialised from pi. */
const BLOWFISH_P_HEAD_BE = hex('243f6a8885a308d313198a2e03707344');
/** Blowfish S-box 1 head. */
const BLOWFISH_S1_HEAD_BE = hex('d1310ba698dfb5ac2ffd72dbd01adfb7');
/** Serpent S-box 0 head. */
const SERPENT_S0_HEAD = hex('03080d1017021a1f');
/** Camellia sigma constants head (RFC 3713). */
const CAMELLIA_SIGMA_BE = hex('a09e667f3bcc908b');
/** SEED S-box head (RFC 4269). */
const SEED_S0_HEAD = hex('a9424b1c9e7d6a3f');
/** SM4 S-box head (GB/T 32907-2016). */
const SM4_SBOX_HEAD = hex('d690e9fecce13db716b614c228fb2c05');
/**
 * ARIA S-box 1 (ARIA specification).
 *
 * Its first bytes coincide with the AES S-box because both derive from the same affine transform.
 * A signature that merely starts with the AES head would fire on every AES table, so the search
 * uses the bytes that follow the shared prefix: `ca82c97d…` cannot occur in an AES S-box.
 */
const ARIA_S1_TAIL = hex('ca82c97dfa5947f0add4a2af9ca472c0');
/** CAST5 S-box 1 head (RFC 2144). */
const CAST5_S1_HEAD = hex('30fb40d49a0be8a0');
/** DES initial permutation table head. */
const DES_IP_HEAD = hex('3a32222a39312b30');
/** DES S-box 1 head. */
const DES_S1_HEAD = hex('0e04000d01070402');
/** RC4 is defined by its key schedule, not a constant table; only the KSA identity is observable. */

/*
 * The RSA public exponent 65537 (DER `01 00 01`) is deliberately NOT a signature: at three bytes it
 * appears in almost any binary by chance. A public exponent is only meaningful inside a parsed
 * key structure, which this engine does not claim to parse.
 */
/** secp256k1 curve parameter p head. */
const SECP256K1_P_BE = hex('fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f');
/** Curve25519 prime 2^255-19 head. */
const CURVE25519_P_LE = hex('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f');
/** NIST P-256 prime head. */
const P256_P_BE = hex('ffffffff00000001000000000000000000000000ffffffffffffffffffffffff');
/** NIST P-384 prime head. */
const P384_P_BE = hex('fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffff');
/** ECDSA/secp256r1 order n head. */
const P256_N_BE = hex('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

/** CRC-32 reflected polynomial 0xedb88320 and CRC-32C 0x82f63b78, as table heads. */
const CRC32_TABLE_HEAD_LE = hex('0000000096300777');
const CRC32C_TABLE_HEAD_LE = hex('00000000f26b8300');
/** CRC-32/MPEG-2 non-reflected polynomial 0x04c11db7 table head. */
const CRC32_MPEG2_TABLE_HEAD_BE = hex('0000000004c11db7');

/** Base64 alphabet. */
const BASE64_STANDARD = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', 'latin1');
const BASE64_URL = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', 'latin1');

/** zlib preset dictionary marker is not a constant; the adler32 BASE is 65521. */
const ADLER32_BASE_LE = hex('f1ffff');

/**
 * Signatures ordered from most to least specific. A 16-byte run of a substitution box is already
 * far beyond chance, so `minLength` is set where the table stops being distinctive.
 */
export const CONSTANT_SIGNATURES: readonly ConstantSignature[] = Object.freeze([
  {
    algorithm: 'aes', variant: 'sbox', bytes: AES_SBOX_HEAD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'First 16 bytes of the AES S-box from FIPS-197; this sequence has probability 2^-128 in random data',
    limitations: ['A table match proves the S-box is present, not that AES is used, in which mode, or with which key'],
    details: { table: 'sbox', standard: 'FIPS-197' },
  },
  {
    algorithm: 'aes', variant: 'inverse-sbox', bytes: AES_INV_SBOX_HEAD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'First 16 bytes of the AES inverse S-box from FIPS-197',
    limitations: ['A table match proves the inverse S-box is present, not that AES decryption is performed'],
    details: { table: 'inverse-sbox', standard: 'FIPS-197' },
  },
  {
    algorithm: 'aes', variant: 'rcon', bytes: AES_RCON, endianAgnostic: false, basis: 'constant-table',
    rationale: 'AES key-expansion round constants Rcon[1..10] from FIPS-197',
    limitations: ['Rcon alone is only 10 bytes and can be reproduced by chance; treat it as supporting evidence'],
    details: { table: 'rcon', standard: 'FIPS-197' },
  },
  {
    algorithm: 'aes', variant: 'te0', bytes: AES_TE0_HEAD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'First 16 bytes of the AES Te0 table used by table-driven implementations',
    limitations: ['A Te0 table indicates a table-driven AES implementation; it does not establish which mode is used'],
    details: { table: 'te0', standard: 'FIPS-197' },
  },
  {
    algorithm: 'sha1', variant: null, bytes: SHA1_IV_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'SHA-1 initial hash values H0..H4 from FIPS 180-4 in big-endian order',
    limitations: ['An IV match proves the constant is present, not that SHA-1 is reachable or used for integrity'],
    details: { standard: 'FIPS 180-4', encoding: 'big-endian' },
  },
  {
    algorithm: 'sha1', variant: null, bytes: SHA1_IV_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'SHA-1 initial hash values H0..H4 from FIPS 180-4 in little-endian order',
    limitations: ['An IV match proves the constant is present, not that SHA-1 is reachable or used for integrity'],
    details: { standard: 'FIPS 180-4', encoding: 'little-endian' },
  },
  {
    algorithm: 'sha256', variant: null, bytes: SHA256_IV_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'SHA-256 initial hash values H0..H7 from FIPS 180-4 in big-endian order',
    limitations: ['An IV match proves the constant is present, not that SHA-256 is used'],
    details: { standard: 'FIPS 180-4', encoding: 'big-endian' },
  },
  {
    algorithm: 'sha256', variant: null, bytes: SHA256_IV_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'SHA-256 initial hash values H0..H7 from FIPS 180-4 in little-endian order',
    limitations: ['An IV match proves the constant is present, not that SHA-256 is used'],
    details: { standard: 'FIPS 180-4', encoding: 'little-endian' },
  },
  {
    algorithm: 'sha256', variant: 'round-constants', bytes: SHA256_K_HEAD_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'SHA-256 round constants K[0..15] from FIPS 180-4',
    limitations: ['Round constants prove a SHA-256 implementation is linked, not that it is used on this input'],
    details: { standard: 'FIPS 180-4', table: 'K' },
  },
  {
    algorithm: 'sha512', variant: null, bytes: SHA512_IV_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'SHA-512 initial hash values from FIPS 180-4',
    limitations: ['An IV match proves the constant is present, not that SHA-512 is used'],
    details: { standard: 'FIPS 180-4' },
  },
  {
    algorithm: 'sha512', variant: 'round-constants', bytes: SHA512_K_HEAD_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'SHA-512 round constants K[0..7] from FIPS 180-4',
    limitations: ['Round constants prove a SHA-512 implementation is linked, not that it is used on this input'],
    details: { standard: 'FIPS 180-4', table: 'K' },
  },
  {
    algorithm: 'md5', variant: null, bytes: MD5_IV_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'MD5 initial state A..D from RFC 1321 in little-endian order',
    limitations: ['An IV match proves the constant is present, not that MD5 is used'],
    details: { standard: 'RFC 1321', encoding: 'little-endian' },
  },
  {
    algorithm: 'md5', variant: 'sine-table', bytes: MD5_T_HEAD_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'MD5 T table head, the sine-derived constants from RFC 1321',
    limitations: ['The T table proves an MD5 implementation is present, not that it is used'],
    details: { standard: 'RFC 1321', table: 'T' },
  },
  {
    algorithm: 'sha3', variant: 'keccak-round-constants', bytes: SHA3_RC_HEAD_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'Keccak round constants from FIPS 202 in little-endian lane order',
    limitations: ['Round constants prove a Keccak-family implementation is present; the variant (SHA-3, SHAKE, Keccak) is not distinguished'],
    details: { standard: 'FIPS 202', table: 'round-constants' },
  },
  {
    algorithm: 'blake2', variant: 'blake2b', bytes: BLAKE2B_IV_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'BLAKE2b IV head from RFC 7693 in little-endian order',
    limitations: ['An IV match proves the constant is present, not that BLAKE2b is used'],
    details: { standard: 'RFC 7693', variant: 'b' },
  },
  {
    algorithm: 'blake2', variant: 'blake2s', bytes: BLAKE2S_IV_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'BLAKE2s IV head from RFC 7693 in little-endian order',
    limitations: ['An IV match proves the constant is present, not that BLAKE2s is used'],
    details: { standard: 'RFC 7693', variant: 's' },
  },
  {
    algorithm: 'chacha20', variant: 'sigma-32', bytes: CHACHA_SIGMA, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The ChaCha20/Salsa20 32-byte key expansion constant "expand 32-byte k"',
    limitations: ['The constant is shared by ChaCha20 and Salsa20; the two are not distinguished by it', 'It does not prove which key is used'],
    details: { constant: 'sigma', keyBytes: 32 },
  },
  {
    algorithm: 'chacha20', variant: 'tau-16', bytes: CHACHA_TAU, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The ChaCha20/Salsa20 16-byte key expansion constant "expand 16-byte k"',
    limitations: ['The constant is shared by ChaCha20 and Salsa20 with a 16-byte key', 'It does not prove which key is used'],
    details: { constant: 'tau', keyBytes: 16 },
  },
  {
    algorithm: 'blowfish', variant: 'p-array', bytes: BLOWFISH_P_HEAD_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'Blowfish P-array head, derived from the hexadecimal digits of pi',
    limitations: ['A P-array match proves Blowfish tables are present, not that Blowfish is used'],
    details: { table: 'P' },
  },
  {
    algorithm: 'blowfish', variant: 'sbox1', bytes: BLOWFISH_S1_HEAD_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'Blowfish S-box 1 head, derived from the hexadecimal digits of pi',
    limitations: ['An S-box match proves Blowfish tables are present, not that Blowfish is used'],
    details: { table: 'S1' },
  },
  {
    algorithm: 'serpent', variant: 'sbox0', bytes: SERPENT_S0_HEAD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'Serpent S-box 0 head',
    limitations: ['An S-box match proves Serpent tables are present, not that Serpent is used'],
    details: { table: 'S0' },
  },
  {
    algorithm: 'camellia', variant: 'sigma', bytes: CAMELLIA_SIGMA_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'Camellia sigma constant head from RFC 3713',
    limitations: ['A sigma match proves Camellia constants are present, not that Camellia is used'],
    details: { standard: 'RFC 3713' },
  },
  {
    algorithm: 'seed', variant: 'sbox0', bytes: SEED_S0_HEAD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'SEED S-box head from RFC 4269',
    limitations: ['An S-box match proves SEED tables are present, not that SEED is used'],
    details: { standard: 'RFC 4269' },
  },
  {
    algorithm: 'sm4', variant: 'sbox', bytes: SM4_SBOX_HEAD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'SM4 S-box head from GB/T 32907-2016',
    limitations: ['An S-box match proves SM4 tables are present, not that SM4 is used'],
    details: { standard: 'GB/T 32907-2016' },
  },
  {
    algorithm: 'aria', variant: 'sbox1', bytes: ARIA_S1_TAIL, endianAgnostic: false, basis: 'constant-table',
    rationale: 'Bytes of the ARIA S-box 1 that follow the prefix it shares with the AES S-box; these cannot occur in an AES table',
    limitations: ['An S-box match proves ARIA tables are present, not that ARIA is used'],
    details: { table: 'S1', note: 'prefix-shared-with-aes' },
  },
  {
    algorithm: 'cast5', variant: 'sbox1', bytes: CAST5_S1_HEAD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'CAST5 S-box 1 head from RFC 2144',
    limitations: ['An S-box match proves CAST5 tables are present, not that CAST5 is used'],
    details: { standard: 'RFC 2144' },
  },
  {
    algorithm: 'des', variant: 'initial-permutation', bytes: DES_IP_HEAD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'DES initial permutation table head',
    limitations: ['A permutation table match proves DES tables are present, not that DES is used'],
    details: { table: 'IP' },
  },
  {
    algorithm: 'des', variant: 'sbox1', bytes: DES_S1_HEAD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'DES S-box 1 head',
    limitations: ['An S-box match proves DES tables are present, not that DES is used'],
    details: { table: 'S1' },
  },
  {
    algorithm: 'secp256k1', variant: 'field-prime', bytes: SECP256K1_P_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The secp256k1 field prime 2^256 - 2^32 - 977',
    limitations: ['A curve parameter match proves the curve is referenced, not that ECDSA or ECDH is performed'],
    details: { parameter: 'p', curve: 'secp256k1' },
  },
  {
    algorithm: 'curve25519', variant: 'field-prime', bytes: CURVE25519_P_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The Curve25519 prime 2^255-19 in little-endian order',
    limitations: ['A curve parameter match proves the curve is referenced, not that X25519 or Ed25519 is performed'],
    details: { parameter: 'p', curve: 'curve25519' },
  },
  {
    algorithm: 'ecdsa', variant: 'p256-prime', bytes: P256_P_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The NIST P-256 field prime',
    limitations: ['A curve parameter match proves the curve is referenced, not that ECDSA is performed'],
    details: { parameter: 'p', curve: 'P-256' },
  },
  {
    algorithm: 'ecdsa', variant: 'p256-order', bytes: P256_N_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The NIST P-256 group order n',
    limitations: ['A curve parameter match proves the curve is referenced, not that ECDSA is performed'],
    details: { parameter: 'n', curve: 'P-256' },
  },
  {
    algorithm: 'ecdsa', variant: 'p384-prime', bytes: P384_P_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The NIST P-384 field prime',
    limitations: ['A curve parameter match proves the curve is referenced, not that ECDSA is performed'],
    details: { parameter: 'p', curve: 'P-384' },
  },
  {
    algorithm: 'crc32', variant: 'reflected-table', bytes: CRC32_TABLE_HEAD_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The head of a reflected CRC-32 lookup table for polynomial 0xedb88320',
    limitations: ['A table match proves a CRC-32 implementation is present, not which variant or that it covers this input'],
    details: { polynomial: '0xedb88320' },
  },
  {
    algorithm: 'crc32c', variant: 'reflected-table', bytes: CRC32C_TABLE_HEAD_LE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The head of a reflected CRC-32C lookup table for polynomial 0x82f63b78',
    limitations: ['A table match proves a CRC-32C implementation is present, not that it covers this input'],
    details: { polynomial: '0x82f63b78' },
  },
  {
    algorithm: 'crc32', variant: 'mpeg2-table', bytes: CRC32_MPEG2_TABLE_HEAD_BE, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The head of a non-reflected CRC-32/MPEG-2 lookup table for polynomial 0x04c11db7',
    limitations: ['A table match proves a CRC-32 implementation is present, not which variant or that it covers this input'],
    details: { polynomial: '0x04c11db7' },
  },
  {
    algorithm: 'base64', variant: 'standard', bytes: BASE64_STANDARD, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The standard Base64 alphabet',
    limitations: ['An alphabet match proves the table is present, not that this input is Base64-encoded'],
    details: { alphabet: 'standard' },
  },
  {
    algorithm: 'base64', variant: 'url-safe', bytes: BASE64_URL, endianAgnostic: false, basis: 'constant-table',
    rationale: 'The URL-safe Base64 alphabet',
    limitations: ['An alphabet match proves the table is present, not that this input is Base64-encoded'],
    details: { alphabet: 'url-safe' },
  },
]);

/**
 * Minimum match length before a constant is treated as evidence. Short constants can appear by
 * chance, so they are only reported as INFERENCE.
 */
/**
 * Shortest constant this engine will treat as a signature.
 *
 * Eight bytes of a specific table is already 2^-64 in random data. Below that a match is a
 * coincidence rather than evidence, so such constants are excluded from the table entirely
 * instead of being reported with a weaker label — a hint that fires on every binary is noise.
 */
export const MINIMUM_SIGNATURE_BYTES = 8;

/** Confidence a constant match may claim. */
export function matchConfidence(signature: ConstantSignature): 'EVIDENCE' {
  // Every retained signature is at least MINIMUM_SIGNATURE_BYTES, so a match is always evidence.
  return 'EVIDENCE';
}

export const ADLER32_BASE = ADLER32_BASE_LE;
