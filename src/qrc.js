// QQ 音乐 QRC 逐字歌词解密（兼容腾讯非标准 S-Box / PC-2 偏移的 3DES-ECB + Zlib）
// 与 QRC / LRC / 翻译 / 罗马音解析器。
import zlib from "node:zlib";

const ENCRYPT = 1;
const DECRYPT = 0;
const QRC_3DES_KEY = Buffer.from("!@#)(*$%123ZXC!@!@#)(NHL", "ascii");

// 腾讯定制 DES S-Box（含历史 S-Box 2 / S-Box 4 差异，不可替换为标准库 DES）
const SBOX = [
  Uint8Array.from([
    14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2,
    13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7,
    3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
  ]),
  Uint8Array.from([
    15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2,
    8, 15, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6,
    9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
  ]),
  Uint8Array.from([
    10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6,
    10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5,
    10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
  ]),
  Uint8Array.from([
    7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15,
    0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14,
    5, 2, 8, 4, 3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
  ]),
  Uint8Array.from([
    2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7,
    13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5,
    6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
  ]),
  Uint8Array.from([
    12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12,
    9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1,
    13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
  ]),
  Uint8Array.from([
    4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9,
    1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8,
    0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
  ]),
  Uint8Array.from([
    13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3,
    7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13,
    15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
  ]),
];

const KEY_RND_SHIFT = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const KEY_PERM_C = [
  56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34,
  26, 18, 10, 2, 59, 51, 43, 35,
];
const KEY_PERM_D = [
  62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36,
  28, 20, 12, 4, 27, 19, 11, 3,
];
const KEY_COMPRESSION = [
  13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26,
  19, 12, 1, 40, 51, 30, 36, 46, 54, 29, 39, 50, 44, 32, 47, 43, 48, 38, 55,
  33, 52, 45, 41, 49, 35, 28, 31,
];

function sboxBit(a) {
  return (a & 32) | ((a & 31) >>> 1) | ((a & 1) << 4);
}

function initialPermutation(input, offset) {
  const v0 =
    (input[offset] |
      (input[offset + 1] << 8) |
      (input[offset + 2] << 16) |
      (input[offset + 3] << 24)) >>>
    0;
  const v1 =
    (input[offset + 4] |
      (input[offset + 5] << 8) |
      (input[offset + 6] << 16) |
      (input[offset + 7] << 24)) >>>
    0;

  const s0 =
    ((((v1 >>> 6) & 1) << 31) |
      (((v1 >>> 14) & 1) << 30) |
      (((v1 >>> 22) & 1) << 29) |
      (((v1 >>> 30) & 1) << 28) |
      (((v0 >>> 6) & 1) << 27) |
      (((v0 >>> 14) & 1) << 26) |
      (((v0 >>> 22) & 1) << 25) |
      (((v0 >>> 30) & 1) << 24) |
      (((v1 >>> 4) & 1) << 23) |
      (((v1 >>> 12) & 1) << 22) |
      (((v1 >>> 20) & 1) << 21) |
      (((v1 >>> 28) & 1) << 20) |
      (((v0 >>> 4) & 1) << 19) |
      (((v0 >>> 12) & 1) << 18) |
      (((v0 >>> 20) & 1) << 17) |
      (((v0 >>> 28) & 1) << 16) |
      (((v1 >>> 2) & 1) << 15) |
      (((v1 >>> 10) & 1) << 14) |
      (((v1 >>> 18) & 1) << 13) |
      (((v1 >>> 26) & 1) << 12) |
      (((v0 >>> 2) & 1) << 11) |
      (((v0 >>> 10) & 1) << 10) |
      (((v0 >>> 18) & 1) << 9) |
      (((v0 >>> 26) & 1) << 8) |
      ((v1 & 1) << 7) |
      (((v1 >>> 8) & 1) << 6) |
      (((v1 >>> 16) & 1) << 5) |
      (((v1 >>> 24) & 1) << 4) |
      ((v0 & 1) << 3) |
      (((v0 >>> 8) & 1) << 2) |
      (((v0 >>> 16) & 1) << 1) |
      ((v0 >>> 24) & 1)) >>>
    0;

  const s1 =
    ((((v1 >>> 7) & 1) << 31) |
      (((v1 >>> 15) & 1) << 30) |
      (((v1 >>> 23) & 1) << 29) |
      (((v1 >>> 31) & 1) << 28) |
      (((v0 >>> 7) & 1) << 27) |
      (((v0 >>> 15) & 1) << 26) |
      (((v0 >>> 23) & 1) << 25) |
      (((v0 >>> 31) & 1) << 24) |
      (((v1 >>> 5) & 1) << 23) |
      (((v1 >>> 13) & 1) << 22) |
      (((v1 >>> 21) & 1) << 21) |
      (((v1 >>> 29) & 1) << 20) |
      (((v0 >>> 5) & 1) << 19) |
      (((v0 >>> 13) & 1) << 18) |
      (((v0 >>> 21) & 1) << 17) |
      (((v0 >>> 29) & 1) << 16) |
      (((v1 >>> 3) & 1) << 15) |
      (((v1 >>> 11) & 1) << 14) |
      (((v1 >>> 19) & 1) << 13) |
      (((v1 >>> 27) & 1) << 12) |
      (((v0 >>> 3) & 1) << 11) |
      (((v0 >>> 11) & 1) << 10) |
      (((v0 >>> 19) & 1) << 9) |
      (((v0 >>> 27) & 1) << 8) |
      (((v1 >>> 1) & 1) << 7) |
      (((v1 >>> 9) & 1) << 6) |
      (((v1 >>> 17) & 1) << 5) |
      (((v1 >>> 25) & 1) << 4) |
      (((v0 >>> 1) & 1) << 3) |
      (((v0 >>> 9) & 1) << 2) |
      (((v0 >>> 17) & 1) << 1) |
      ((v0 >>> 25) & 1)) >>>
    0;

  return [s0, s1];
}

function inversePermutation(s0, s1, out, offset) {
  out[offset + 3] =
    (((s1 >>> 24) & 1) << 7) |
    (((s0 >>> 24) & 1) << 6) |
    (((s1 >>> 16) & 1) << 5) |
    (((s0 >>> 16) & 1) << 4) |
    (((s1 >>> 8) & 1) << 3) |
    (((s0 >>> 8) & 1) << 2) |
    ((s1 & 1) << 1) |
    (s0 & 1);
  out[offset + 2] =
    (((s1 >>> 25) & 1) << 7) |
    (((s0 >>> 25) & 1) << 6) |
    (((s1 >>> 17) & 1) << 5) |
    (((s0 >>> 17) & 1) << 4) |
    (((s1 >>> 9) & 1) << 3) |
    (((s0 >>> 9) & 1) << 2) |
    (((s1 >>> 1) & 1) << 1) |
    ((s0 >>> 1) & 1);
  out[offset + 1] =
    (((s1 >>> 26) & 1) << 7) |
    (((s0 >>> 26) & 1) << 6) |
    (((s1 >>> 18) & 1) << 5) |
    (((s0 >>> 18) & 1) << 4) |
    (((s1 >>> 10) & 1) << 3) |
    (((s0 >>> 10) & 1) << 2) |
    (((s1 >>> 2) & 1) << 1) |
    ((s0 >>> 2) & 1);
  out[offset + 0] =
    (((s1 >>> 27) & 1) << 7) |
    (((s0 >>> 27) & 1) << 6) |
    (((s1 >>> 19) & 1) << 5) |
    (((s0 >>> 19) & 1) << 4) |
    (((s1 >>> 11) & 1) << 3) |
    (((s0 >>> 11) & 1) << 2) |
    (((s1 >>> 3) & 1) << 1) |
    ((s0 >>> 3) & 1);
  out[offset + 7] =
    (((s1 >>> 28) & 1) << 7) |
    (((s0 >>> 28) & 1) << 6) |
    (((s1 >>> 20) & 1) << 5) |
    (((s0 >>> 20) & 1) << 4) |
    (((s1 >>> 12) & 1) << 3) |
    (((s0 >>> 12) & 1) << 2) |
    (((s1 >>> 4) & 1) << 1) |
    ((s0 >>> 4) & 1);
  out[offset + 6] =
    (((s1 >>> 29) & 1) << 7) |
    (((s0 >>> 29) & 1) << 6) |
    (((s1 >>> 21) & 1) << 5) |
    (((s0 >>> 21) & 1) << 4) |
    (((s1 >>> 13) & 1) << 3) |
    (((s0 >>> 13) & 1) << 2) |
    (((s1 >>> 5) & 1) << 1) |
    ((s0 >>> 5) & 1);
  out[offset + 5] =
    (((s1 >>> 30) & 1) << 7) |
    (((s0 >>> 30) & 1) << 6) |
    (((s1 >>> 22) & 1) << 5) |
    (((s0 >>> 22) & 1) << 4) |
    (((s1 >>> 14) & 1) << 3) |
    (((s0 >>> 14) & 1) << 2) |
    (((s1 >>> 6) & 1) << 1) |
    ((s0 >>> 6) & 1);
  out[offset + 4] =
    (((s1 >>> 31) & 1) << 7) |
    (((s0 >>> 31) & 1) << 6) |
    (((s1 >>> 23) & 1) << 5) |
    (((s0 >>> 23) & 1) << 4) |
    (((s1 >>> 15) & 1) << 3) |
    (((s0 >>> 15) & 1) << 2) |
    (((s1 >>> 7) & 1) << 1) |
    ((s0 >>> 7) & 1);
}

function feistel(state, key) {
  const s = state >>> 0;
  const t1 =
    (((s & 1) << 31) |
      ((s & 0xf8000000) >>> 1) |
      ((s & 0x1f800000) >>> 3) |
      ((s & 0x01f80000) >>> 5) |
      ((s & 0x001f8000) >>> 7)) >>>
    0;
  const t2 =
    (((s & 0x0001f800) << 15) |
      ((s & 0x00001f80) << 13) |
      ((s & 0x000001f8) << 11) |
      ((s & 0x0000001f) << 9) |
      ((s & 0x80000000) >>> 23)) >>>
    0;

  const k0 = ((t1 >>> 24) & 0xff) ^ key[0];
  const k1 = ((t1 >>> 16) & 0xff) ^ key[1];
  const k2 = ((t1 >>> 8) & 0xff) ^ key[2];
  const k3 = ((t2 >>> 24) & 0xff) ^ key[3];
  const k4 = ((t2 >>> 16) & 0xff) ^ key[4];
  const k5 = ((t2 >>> 8) & 0xff) ^ key[5];

  const sub =
    ((SBOX[0][sboxBit(k0 >>> 2)] << 28) |
      (SBOX[1][sboxBit(((k0 & 0x03) << 4) | (k1 >>> 4))] << 24) |
      (SBOX[2][sboxBit(((k1 & 0x0f) << 2) | (k2 >>> 6))] << 20) |
      (SBOX[3][sboxBit(k2 & 0x3f)] << 16) |
      (SBOX[4][sboxBit(k3 >>> 2)] << 12) |
      (SBOX[5][sboxBit(((k3 & 0x03) << 4) | (k4 >>> 4))] << 8) |
      (SBOX[6][sboxBit(((k4 & 0x0f) << 2) | (k5 >>> 6))] << 4) |
      SBOX[7][sboxBit(k5 & 0x3f)]) >>>
    0;

  return (
    ((((sub >>> 16) & 1) << 31) |
      (((sub >>> 25) & 1) << 30) |
      (((sub >>> 12) & 1) << 29) |
      (((sub >>> 11) & 1) << 28) |
      (((sub >>> 3) & 1) << 27) |
      (((sub >>> 20) & 1) << 26) |
      (((sub >>> 4) & 1) << 25) |
      (((sub >>> 15) & 1) << 24) |
      (((sub >>> 31) & 1) << 23) |
      (((sub >>> 17) & 1) << 22) |
      (((sub >>> 9) & 1) << 21) |
      (((sub >>> 6) & 1) << 20) |
      (((sub >>> 27) & 1) << 19) |
      (((sub >>> 14) & 1) << 18) |
      (((sub >>> 1) & 1) << 17) |
      (((sub >>> 22) & 1) << 16) |
      (((sub >>> 30) & 1) << 15) |
      (((sub >>> 24) & 1) << 14) |
      (((sub >>> 8) & 1) << 13) |
      (((sub >>> 18) & 1) << 12) |
      ((sub & 1) << 11) |
      (((sub >>> 5) & 1) << 10) |
      (((sub >>> 29) & 1) << 9) |
      (((sub >>> 23) & 1) << 8) |
      (((sub >>> 13) & 1) << 7) |
      (((sub >>> 19) & 1) << 6) |
      (((sub >>> 2) & 1) << 5) |
      (((sub >>> 26) & 1) << 4) |
      (((sub >>> 10) & 1) << 3) |
      (((sub >>> 21) & 1) << 2) |
      (((sub >>> 28) & 1) << 1) |
      ((sub >>> 7) & 1)) >>>
    0
  );
}

function keySchedule(keyBytes, keyOffset, mode) {
  const schedule = Array.from({ length: 16 }, () => new Uint8Array(6));
  const v0 =
    (keyBytes[keyOffset] |
      (keyBytes[keyOffset + 1] << 8) |
      (keyBytes[keyOffset + 2] << 16) |
      (keyBytes[keyOffset + 3] << 24)) >>>
    0;
  const v1 =
    (keyBytes[keyOffset + 4] |
      (keyBytes[keyOffset + 5] << 8) |
      (keyBytes[keyOffset + 6] << 16) |
      (keyBytes[keyOffset + 7] << 24)) >>>
    0;

  let c = 0;
  for (let i = 0; i < 28; i++) {
    const b = KEY_PERM_C[i];
    const bit = b < 32 ? (v0 >>> (31 - b)) & 1 : (v1 >>> (63 - b)) & 1;
    c = (c | (bit << (31 - i))) >>> 0;
  }

  let d = 0;
  for (let i = 0; i < 28; i++) {
    const b = KEY_PERM_D[i];
    const bit = b < 32 ? (v0 >>> (31 - b)) & 1 : (v1 >>> (63 - b)) & 1;
    d = (d | (bit << (31 - i))) >>> 0;
  }

  for (let i = 0; i < 16; i++) {
    const shift = KEY_RND_SHIFT[i];
    c = (((c << shift) | (c >>> (28 - shift))) & 0xfffffff0) >>> 0;
    d = (((d << shift) | (d >>> (28 - shift))) & 0xfffffff0) >>> 0;

    const togen = mode === DECRYPT ? 15 - i : i;
    const roundKey = schedule[togen];
    for (let j = 0; j < 24; j++) {
      const bit = (c >>> (31 - KEY_COMPRESSION[j])) & 1;
      roundKey[j >>> 3] |= bit << (7 - (j & 7));
    }
    for (let j = 24; j < 48; j++) {
      // 保留腾讯原始 PC-2 偏移量 (-27)
      const bit = (d >>> (31 - (KEY_COMPRESSION[j] - 27))) & 1;
      roundKey[j >>> 3] |= bit << (7 - (j & 7));
    }
  }
  return schedule;
}

const DECRYPT_3DES_SCHEDULE = [
  keySchedule(QRC_3DES_KEY, 16, DECRYPT),
  keySchedule(QRC_3DES_KEY, 8, ENCRYPT),
  keySchedule(QRC_3DES_KEY, 0, DECRYPT),
];

function desCryptBlock(input, inOffset, out, outOffset, schedule) {
  let [s0, s1] = initialPermutation(input, inOffset);
  for (let i = 0; i < 15; i++) {
    const prevS1 = s1;
    s1 = (feistel(s1, schedule[i]) ^ s0) >>> 0;
    s0 = prevS1;
  }
  s0 = (feistel(s1, schedule[15]) ^ s0) >>> 0;
  inversePermutation(s0, s1, out, outOffset);
}

/**
 * 解密 QQ 音乐 PlayLyricInfo 返回的十六进制加密 QRC / 翻译 / 罗马音字符串。
 */
export function decryptQrc(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // 若本身已是明文 LRC 或 XML，直接返回
  if (trimmed.startsWith("[") || trimmed.startsWith("<")) return trimmed;
  if (!/^[0-9a-fA-F]+$/.test(trimmed) || trimmed.length < 16 || trimmed.length % 16 !== 0) {
    return trimmed;
  }

  try {
    const encrypted = Buffer.from(trimmed, "hex");
    const decrypted = Buffer.allocUnsafe(encrypted.length);
    const tmp = Buffer.allocUnsafe(8);
    for (let offset = 0; offset < encrypted.length; offset += 8) {
      desCryptBlock(encrypted, offset, tmp, 0, DECRYPT_3DES_SCHEDULE[0]);
      desCryptBlock(tmp, 0, tmp, 0, DECRYPT_3DES_SCHEDULE[1]);
      desCryptBlock(tmp, 0, decrypted, offset, DECRYPT_3DES_SCHEDULE[2]);
    }
    const inflated = zlib.inflateSync(decrypted);
    return inflated.toString("utf8").replace(/^\uFEFF/, "");
  } catch {
    return "";
  }
}

function unescapeXmlEntities(str) {
  return String(str || "")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function extractQrcContent(text) {
  if (typeof text !== "string" || !text.trim()) return "";
  const match = /LyricContent="([\s\S]*?)"/i.exec(text);
  if (match) return unescapeXmlEntities(match[1]);
  return text;
}

const LRC_TIME_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const QRC_LINE_RE = /^\[(\d+),(\d+)\](.*)$/;
// QRC 逐字格式：`词文本(开始ms,持续ms)`（非贪婪捕获确保正文含括号时不被误截断）
const QRC_WORD_RE = /([\s\S]*?)\((-?\d+),(\d+)\)/g;

function formatLrcTimestamp(ms) {
  const safe = Math.max(0, Math.round(ms));
  const min = Math.floor(safe / 60000);
  const sec = Math.floor((safe % 60000) / 1000);
  const milli = safe % 1000;
  return `[${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(milli).padStart(3, "0")}]`;
}

function parseTranslationEntries(lrcText) {
  const entries = [];
  if (typeof lrcText !== "string" || !lrcText.trim()) return entries;
  const content = extractQrcContent(lrcText);
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // 兼容译文为 QRC 格式 `[start,dur]text(s,d)...`
    const qrcMatch = QRC_LINE_RE.exec(trimmed);
    if (qrcMatch) {
      const time = Math.max(0, Number(qrcMatch[1]));
      const text = qrcMatch[3].replace(/\(-?\d+,\d+\)/g, "").trim();
      if (text && text !== "//") entries.push({ time, text });
      continue;
    }
    const matches = [...trimmed.matchAll(LRC_TIME_RE)];
    if (matches.length === 0) continue;
    const text = trimmed.replace(LRC_TIME_RE, "").trim();
    if (!text || text === "//") continue;
    for (const m of matches) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const frac = (m[3] || "0").padEnd(3, "0").slice(0, 3);
      entries.push({ time: min * 60000 + sec * 1000 + Number(frac), text });
    }
  }
  entries.sort((a, b) => a.time - b.time);
  return entries;
}

function attachTranslations(lines, transText) {
  const transEntries = parseTranslationEntries(transText);
  if (!transEntries.length || !lines.length) return lines;

  const used = new Uint8Array(transEntries.length);

  // 第一轮：精确时间戳匹配
  for (const line of lines) {
    const idx = transEntries.findIndex(
      (tr, i) => !used[i] && tr.time === line.time,
    );
    if (idx >= 0) {
      used[idx] = 1;
      if (transEntries[idx].text !== line.text) {
        line.translation = transEntries[idx].text;
      }
    }
  }

  // 第二轮：±500ms 容差内最近未配对译文
  for (const line of lines) {
    if (line.translation) continue;
    let bestIdx = -1;
    let bestDiff = 501;
    for (let i = 0; i < transEntries.length; i++) {
      if (used[i]) continue;
      const diff = Math.abs(transEntries[i].time - line.time);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      used[bestIdx] = 1;
      if (transEntries[bestIdx].text !== line.text) {
        line.translation = transEntries[bestIdx].text;
      }
    }
  }

  return lines;
}

function qrcToPlainLrc(rawText) {
  const content = extractQrcContent(rawText);
  if (!content.trim()) return undefined;
  // 若本身已是标准 LRC，直接返回
  if (!/^\[\d+,\d+\]/m.test(content)) {
    return content.trim() || undefined;
  }
  const out = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const m = QRC_LINE_RE.exec(trimmed);
    if (!m) {
      if (/^\[(?:ti|ar|al|by|offset):/i.test(trimmed)) out.push(trimmed);
      continue;
    }
    const lineStart = Math.max(0, Number(m[1]));
    const text = m[3].replace(/\(-?\d+,\d+\)/g, "").trim();
    if (!text) continue;
    out.push(`${formatLrcTimestamp(lineStart)}${text}`);
  }
  return out.length > 0 ? out.join("\n") : undefined;
}

/**
 * 解析 QRC 原文与翻译/罗马音，产出 Dreamisle LyricsPayload（含逐字 lines 与兼容 lrc/tlyric/romalrc）。
 */
export function parseQQMusicLyrics({ lyric, trans, roma } = {}) {
  const rawMain = extractQrcContent(lyric || "");
  const rawTrans = extractQrcContent(trans || "");
  const rawRoma = extractQrcContent(roma || "");

  const lines = [];
  if (rawMain && /^\[\d+,\d+\]/m.test(rawMain)) {
    for (const rawLine of rawMain.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const lineMatch = QRC_LINE_RE.exec(trimmed);
      if (!lineMatch) continue;

      const lineStart = Math.max(0, Number(lineMatch[1]));
      const lineDur = Math.max(0, Number(lineMatch[2]));
      const body = lineMatch[3];
      const words = [];
      let fullText = "";

      QRC_WORD_RE.lastIndex = 0;
      let wm;
      while ((wm = QRC_WORD_RE.exec(body)) !== null) {
        const token = wm[1];
        const start = Math.max(0, Number(wm[2]));
        const dur = Math.max(1, Number(wm[3]));
        if (!token) continue;
        fullText += token;
        words.push({
          time: start,
          endTime: start + dur,
          text: token,
        });
      }

      const cleanText = fullText.trim();
      if (!cleanText) continue;
      if (words.length > 0) {
        lines.push({ time: lineStart, text: cleanText, words });
      } else {
        const fallbackText = body.replace(/\(-?\d+,\d+\)/g, "").trim();
        if (fallbackText) {
          lines.push({
            time: lineStart,
            text: fallbackText,
            ...(lineDur > 0
              ? {
                  words: [
                    {
                      time: lineStart,
                      endTime: lineStart + lineDur,
                      text: fallbackText,
                    },
                  ],
                }
              : {}),
          });
        }
      }
    }
  }

  const structuredLines =
    lines.length > 0 ? attachTranslations(lines, rawTrans) : undefined;
  const lrc = qrcToPlainLrc(rawMain);
  const tlyric = qrcToPlainLrc(rawTrans);
  const romalrc = qrcToPlainLrc(rawRoma);

  if (!lrc && !structuredLines) return null;
  return {
    ...(lrc ? { lrc } : {}),
    ...(tlyric ? { tlyric } : {}),
    ...(romalrc ? { romalrc } : {}),
    ...(structuredLines ? { lines: structuredLines } : {}),
  };
}
