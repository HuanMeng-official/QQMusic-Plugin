// QQ 音乐请求签名（zzc）与通用哈希工具（纯 Node 内置 crypto，零外部依赖）。
import crypto from "node:crypto";

const PART_1_INDEXES = [23, 14, 6, 36, 16, 7, 19];
const PART_2_INDEXES = [16, 1, 32, 12, 19, 27, 8, 5];
const SCRAMBLE_VALUES = [
  89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143,
  161, 121, 179,
];

/**
 * 计算 QQ 音乐 musics.fcg 接口所需的 zzc 签名。
 */
export function zzcSign(payload) {
  const input =
    typeof payload === "string"
      ? Buffer.from(payload, "utf8")
      : Buffer.from(payload);
  const hashHex = crypto
    .createHash("sha1")
    .update(input)
    .digest("hex")
    .toUpperCase();

  let part1 = "";
  for (const idx of PART_1_INDEXES) part1 += hashHex[idx] || "";

  let part2 = "";
  for (const idx of PART_2_INDEXES) part2 += hashHex[idx] || "";

  const part3 = Buffer.allocUnsafe(20);
  for (let i = 0; i < SCRAMBLE_VALUES.length; i++) {
    part3[i] = SCRAMBLE_VALUES[i] ^ parseInt(hashHex.slice(i * 2, i * 2 + 2), 16);
  }
  const b64Part = part3.toString("base64").replace(/[\\/+=]/g, "");
  return `zzc${part1}${b64Part}${part2}`.toLowerCase();
}

/**
 * 腾讯通用 Hash33 算法（计算 g_tk 时传 init = 5381）。
 */
export function hash33(str, init = 0) {
  let h = init | 0;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return h & 0x7fffffff;
}

/**
 * 生成 QQ 音乐搜索接口使用的随机 searchID。
 */
export function generateSearchId() {
  const prefix = BigInt(1 + Math.floor(Math.random() * 20)) * 18014398509481984n;
  const mid = BigInt(Math.floor(Math.random() * 4194304)) * 4294967296n;
  const ms = BigInt(Date.now() % (24 * 60 * 60 * 1000));
  return (prefix + mid + ms).toString();
}
