// QQ 音乐 API 客户端：统一封装 musicu/musics CGI 网关、zzc 签名、加密凭证持久化和自动续期、
// 微信扫码与 Cookie 凭据管理、以及账号档案与会员状态查询。
import crypto from "node:crypto";
import { PluginError } from "dreamisle-plugin-sdk";
import { hash33, zzcSign } from "./sign.js";

const CREDENTIAL_SECRET_KEY = "qqmusic_credential_v1";
const DEVICE_STORAGE_KEY = "qqmusic_device_meta";
const PROFILE_STORAGE_KEY = "qqmusic_profile_cache";

const ANDROID_UA = "QQMusic 20090008(android 13)";
const WEB_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MUSICU_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";
const MUSICU_FALLBACK_URL = "https://u6.y.qq.com/cgi-bin/musicu.fcg";
const MUSICS_URL = "https://u.y.qq.com/cgi-bin/musics.fcg";
const MUSICS_FALLBACK_URL = "https://u6.y.qq.com/cgi-bin/musics.fcg";
const LEGACY_PROFILE_URL =
  "https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg";
const LEGACY_PROFILE_FALLBACK_URL =
  "https://c6.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg";

const AUTH_ERROR_CODES = new Set([1000, 104400, 104401]);
const PLATFORM_COMPAT_ERROR_CODES = new Set([104402, 104403]);
const SAFE_AUTH_COOKIE_KEYS = new Set([
  "uin",
  "qqmusic_uin",
  "wxuin",
  "qm_keyst",
  "qqmusic_key",
  "euin",
  "tmeLoginType",
  "wxopenid",
  "wxunionid",
  "psrf_qqopenid",
  "psrf_qqunionid",
  "psrf_musickey_createtime",
  "music_ignore_pskey",
  "p_skey",
  "skey",
  "p_uin",
]);

function isSafeCookieToken(val) {
  return (
    typeof val === "string" &&
    val.length > 0 &&
    /^[\x21-\x7e]+$/.test(val) &&
    !val.includes(";")
  );
}

function sanitizeAuthCookies(rawMap) {
  const clean = {};
  if (!rawMap || typeof rawMap !== "object") return clean;
  for (const [k, v] of Object.entries(rawMap)) {
    if (!SAFE_AUTH_COOKIE_KEYS.has(k)) continue;
    const val = String(v ?? "").trim();
    if (isSafeCookieToken(k) && isSafeCookieToken(val)) {
      clean[k] = val;
    }
  }
  return clean;
}

function safeUrlForLog(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(rawUrl || "").slice(0, 120);
  }
}

export function upgradeHttps(url) {
  if (typeof url !== "string" || !url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (trimmed.startsWith("http://")) return `https://${trimmed.slice(7)}`;
  return trimmed;
}

export function normalizeUin(raw) {
  if (raw == null) return "";
  let s = String(raw).trim();
  if (!s) return "";
  // 浏览器 Cookie 中的 QQ 号常见前缀 `o0`（如 `o0123456789`）
  if (/^o0*\d+$/i.test(s)) {
    s = s.replace(/^o0*/i, "");
  }
  return /^\d+$/.test(s) && s !== "0" ? s : "";
}

export function parseCookieString(raw) {
  const map = {};
  if (typeof raw !== "string") return map;
  const cleaned = raw
    .replace(/[\r\n]+/g, " ")
    .trim()
    .replace(/^cookie\s*:\s*/i, "");
  for (const part of cleaned.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    if (
      lower === "path" ||
      lower === "domain" ||
      lower === "expires" ||
      lower === "max-age" ||
      lower === "samesite" ||
      lower === "secure" ||
      lower === "httponly"
    ) {
      continue;
    }
    map[key] = val;
  }
  return map;
}

export function parseCredentialFromCookie(rawCookie) {
  const map = parseCookieString(rawCookie);
  const uin =
    normalizeUin(map.uin) ||
    normalizeUin(map.qqmusic_uin) ||
    normalizeUin(map.wxuin) ||
    normalizeUin(map.musicid) ||
    normalizeUin(map.str_musicid);
  const musickey = (
    map.qm_keyst ||
    map.qqmusic_key ||
    map.musickey ||
    map.psrf_musickey ||
    ""
  ).trim();
  const loginTypeRaw = Number(map.tmeLoginType || map.login_type || 0);
  const loginType =
    loginTypeRaw === 1 || loginTypeRaw === 2
      ? loginTypeRaw
      : musickey.startsWith("W_X")
        ? 1
        : 2;

  return {
    musicid: uin ? Number(uin) : 0,
    str_musicid: uin || "",
    musickey,
    openid: map.wxopenid || map.psrf_qqopenid || map.openid || "",
    unionid: map.wxunionid || map.psrf_qqunionid || map.unionid || "",
    refresh_token:
      map.wxrefresh_token || map.psrf_qqrefresh_token || map.refresh_token || "",
    access_token: map.psrf_qqaccess_token || map.access_token || "",
    refresh_key: map.refresh_key || "",
    encryptUin: map.euin || map.encryptUin || "",
    loginType,
    musickeyCreateTime: Number(map.psrf_musickey_createtime || 0) || 0,
    keyExpiresIn: Number(map.keyExpiresIn || 0) || 0,
    rawCookies: sanitizeAuthCookies(map),
  };
}

export function normalizeCredentialFromLogin(raw) {
  if (!raw || typeof raw !== "object") return null;
  const strMusicId =
    normalizeUin(raw.str_musicid) || normalizeUin(raw.musicid) || "";
  const musickey = typeof raw.musickey === "string" ? raw.musickey.trim() : "";
  if (!strMusicId || !musickey) return null;

  const loginType =
    Number(raw.loginType || raw.login_type || 0) ||
    (musickey.startsWith("W_X") ? 1 : 2);
  return {
    musicid: Number(strMusicId),
    str_musicid: strMusicId,
    musickey,
    openid: String(raw.openid || ""),
    unionid: String(raw.unionid || ""),
    refresh_token: String(raw.refresh_token || ""),
    access_token: String(raw.access_token || ""),
    refresh_key: String(raw.refresh_key || ""),
    expired_at: Number(raw.expired_at || 0) || 0,
    musickeyCreateTime:
      Number(raw.musickeyCreateTime || 0) || Math.floor(Date.now() / 1000),
    keyExpiresIn: Number(raw.keyExpiresIn || 0) || 0,
    encryptUin: String(raw.encryptUin || ""),
    loginType,
    rawCookies: {},
  };
}

export function createQQMusicClient(ctx) {
  let cachedCred = null;
  let credLoaded = false;
  let deviceMeta = null;
  let refreshInFlight = null;

  async function ensureDeviceMeta() {
    if (deviceMeta) return deviceMeta;
    const stored = await ctx.storage.get(DEVICE_STORAGE_KEY);
    if (stored && typeof stored.guid === "string" && stored.guid.length >= 10) {
      deviceMeta = stored;
      return deviceMeta;
    }
    deviceMeta = {
      guid: crypto.randomBytes(16).toString("hex"),
      qimei36: crypto.randomBytes(18).toString("hex"),
    };
    await ctx.storage.set(DEVICE_STORAGE_KEY, deviceMeta);
    return deviceMeta;
  }

  async function getCredential() {
    if (credLoaded) return cachedCred ? { ...cachedCred } : null;
    credLoaded = true;
    const raw = await ctx.secrets.get(CREDENTIAL_SECRET_KEY);
    if (!raw) {
      cachedCred = null;
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.musickey) {
        cachedCred = parsed;
        return { ...cachedCred };
      }
    } catch {}
    cachedCred = null;
    return null;
  }

  async function saveCredential(cred) {
    credLoaded = true;
    if (!cred || !cred.musickey || !cred.str_musicid) {
      cachedCred = null;
      await ctx.secrets.delete(CREDENTIAL_SECRET_KEY);
      return;
    }
    cachedCred = { ...cred };
    await ctx.secrets.set(CREDENTIAL_SECRET_KEY, JSON.stringify(cachedCred));
  }

  async function clearAuth() {
    credLoaded = true;
    cachedCred = null;
    await ctx.secrets.delete(CREDENTIAL_SECRET_KEY);
    await ctx.storage.delete(PROFILE_STORAGE_KEY);
  }

  async function hasSession() {
    const cred = await getCredential();
    return Boolean(cred?.str_musicid && cred?.musickey);
  }

  function buildCookieHeader(cred, extra = {}) {
    const base = sanitizeAuthCookies(cred?.rawCookies);
    if (cred?.str_musicid) {
      base.uin = cred.str_musicid;
      base.qqmusic_uin = cred.str_musicid;
      if (cred.loginType === 1) base.wxuin = cred.str_musicid;
    }
    if (cred?.musickey) {
      base.qm_keyst = cred.musickey;
      base.qqmusic_key = cred.musickey;
    }
    if (cred?.encryptUin) {
      base.euin = cred.encryptUin;
    }
    if (cred?.loginType) {
      base.tmeLoginType = String(cred.loginType);
    }
    if (extra && typeof extra === "object") {
      Object.assign(base, extra);
    }
    return Object.entries(base)
      .map(([k, v]) => [String(k).trim(), String(v ?? "").trim()])
      .filter(([k, v]) => isSafeCookieToken(k) && isSafeCookieToken(v))
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  async function buildComm(platform, cred, commOverride = null) {
    const dev = await ensureDeviceMeta();
    const uinStr = cred?.str_musicid || "0";
    const uinNum = Number(uinStr) || 0;
    const gtk = cred?.musickey ? hash33(cred.musickey, 5381) : 5381;

    let comm;
    if (platform === "desktop") {
      comm = {
        ct: "19",
        cv: "2201",
        chid: "0",
        g_tk: String(gtk),
        guid: dev.guid.toUpperCase(),
        format: "json",
        inCharset: "utf-8",
        outCharset: "utf-8",
        ...(uinNum ? { uin: String(uinNum) } : { uin: "0" }),
        ...(cred?.loginType ? { tmeLoginType: String(cred.loginType) } : {}),
      };
    } else if (platform === "web") {
      comm = {
        ct: "24",
        cv: "4747474",
        platform: "yqq.json",
        chid: "0",
        uin: String(uinNum),
        g_tk: String(gtk),
        g_tk_new_20200303: String(gtk),
        format: "json",
        inCharset: "utf-8",
        outCharset: "utf-8",
        notice: "0",
        needNewCode: "1",
        ...(cred?.loginType ? { tmeLoginType: String(cred.loginType) } : {}),
      };
    } else {
      // 默认 android 通道：兼容性最好，支持绝大多数推荐、歌词、歌单与收藏模块
      comm = {
        ct: "11",
        cv: "20090008",
        v: "20090008",
        chid: "10003505",
        tmeAppID: "qqmusic",
        format: "json",
        inCharset: "utf-8",
        outCharset: "utf-8",
        QIMEI36: dev.qimei36,
        OpenUDID: dev.guid,
        udid: dev.guid,
        ...(uinNum ? { qq: String(uinNum), uin: String(uinNum) } : { uin: "0" }),
        ...(cred?.musickey ? { authst: cred.musickey } : {}),
        ...(cred?.loginType ? { tmeLoginType: String(cred.loginType) } : {}),
      };
    }

    if (commOverride && typeof commOverride === "object") {
      for (const [k, v] of Object.entries(commOverride)) {
        if (v === null || v === undefined || v === "") delete comm[k];
        else comm[k] = String(v);
      }
    }
    return comm;
  }

  function isCredentialNearExpiry(cred) {
    if (!cred?.musickey || !cred?.refresh_key) return false;
    if (!cred.musickeyCreateTime || !cred.keyExpiresIn) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    // 距离过期不足 6 小时主动续期
    return nowSec >= cred.musickeyCreateTime + cred.keyExpiresIn - 6 * 3600;
  }

  async function refreshCredential({ force = false, signal } = {}) {
    const cred = await getCredential();
    if (!cred || !cred.musickey) return null;
    if (!force && !isCredentialNearExpiry(cred)) return cred;
    if (!cred.refresh_key && !cred.refresh_token) return cred;
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
      try {
        const param =
          cred.loginType === 1
            ? {
                openid: cred.openid || "",
                refresh_token: cred.refresh_token || "",
                str_musicid: cred.str_musicid,
                musickey: cred.musickey,
                unionid: cred.unionid || "",
                refresh_key: cred.refresh_key || "",
                loginMode: 2,
              }
            : {
                openid: cred.openid || "",
                access_token: cred.access_token || "",
                refresh_token: cred.refresh_token || "",
                expired_in: cred.expired_at || 0,
                musicid: cred.musicid,
                str_musicid: cred.str_musicid,
                musickey: cred.musickey,
                refresh_key: cred.refresh_key || "",
                loginMode: 2,
              };
        const res = await cgiRaw(
          {
            req: {
              module: "music.login.LoginServer",
              method: "Login",
              param,
            },
          },
          {
            platform: "android",
            sign: false,
            signal,
            commOverride: { tmeLoginType: cred.loginType || 1 },
            skipAutoRefresh: true,
          },
        );
        const sub = res?.req;
        if (sub?.code === 0 && sub?.data) {
          const next = normalizeCredentialFromLogin(sub.data);
          if (next) {
            next.rawCookies = cred.rawCookies || {};
            if (!next.encryptUin && cred.encryptUin) {
              next.encryptUin = cred.encryptUin;
            }
            await saveCredential(next);
            ctx.logger.info("QQ 音乐登录凭证已自动续期");
            return next;
          }
        }
      } catch (err) {
        ctx.logger.warn(`QQ 音乐凭证自动续期失败: ${err?.message || err}`);
      } finally {
        refreshInFlight = null;
      }
      return cred;
    })();

    return refreshInFlight;
  }

  async function cgiRaw(
    reqs,
    {
      platform = "desktop",
      sign = false,
      signal,
      commOverride = null,
      timeoutMs = 12000,
      skipAutoRefresh = false,
      anonymous = false,
    } = {},
  ) {
    let cred = anonymous ? null : await getCredential();
    if (!anonymous && !skipAutoRefresh && cred && isCredentialNearExpiry(cred)) {
      cred = (await refreshCredential({ force: false, signal })) || cred;
    }

    const comm = await buildComm(platform, cred, commOverride);
    const payload = { comm, ...reqs };
    const body = JSON.stringify(payload);
    const reqLabel =
      Object.values(reqs || {})
        .map((r) => (r?.module && r?.method ? `${r.module}.${r.method}` : r?.method))
        .filter(Boolean)
        .join(",") || "cgi";

    const querySuffix = sign ? `?_=${Date.now()}&sign=${zzcSign(body)}` : "";
    const primaryUrl = sign
      ? `${MUSICS_URL}${querySuffix}`
      : MUSICU_URL;
    const fallbackUrl = sign
      ? `${MUSICS_FALLBACK_URL}${querySuffix}`
      : MUSICU_FALLBACK_URL;

    const headers = {
      "User-Agent": platform === "android" ? ANDROID_UA : WEB_UA,
      Referer: "https://y.qq.com/",
      Origin: "https://y.qq.com",
      "Content-Type": "application/json",
    };
    if (!anonymous && cred) {
      const cookieHeader = buildCookieHeader(cred);
      if (cookieHeader) headers.Cookie = cookieHeader;
    }

    const primaryTimeout = Math.max(3000, Number(timeoutMs) || 10000);
    const fallbackTimeout = Math.max(3000, Math.min(primaryTimeout, 6000));

    const doPost = async (targetUrl, ms) =>
      ctx.http.fetch(targetUrl, {
        method: "POST",
        headers,
        body,
        timeoutMs: ms,
        signal,
      });

    let res;
    let usedUrl = primaryUrl;
    try {
      res = await doPost(primaryUrl, primaryTimeout);
    } catch (err) {
      const retryable =
        !signal?.aborted &&
        (err?.code === "NETWORK_ERROR" || err?.code === "TIMEOUT");
      ctx.logger.warn(
        `QQ 音乐主网关请求失败 [${reqLabel}] (${safeUrlForLog(primaryUrl)}): ${err?.code || "ERR"} ${err?.message || err}`,
      );
      if (!retryable) throw err;
      usedUrl = fallbackUrl;
      try {
        res = await doPost(fallbackUrl, fallbackTimeout);
      } catch (fallbackErr) {
        ctx.logger.warn(
          `QQ 音乐备用网关请求失败 [${reqLabel}] (${safeUrlForLog(fallbackUrl)}): ${fallbackErr?.code || "ERR"} ${fallbackErr?.message || fallbackErr}`,
        );
        throw fallbackErr;
      }
    }

    if (!res.ok) {
      ctx.logger.warn(
        `QQ 音乐接口返回 HTTP ${res.status} [${reqLabel}] (${safeUrlForLog(usedUrl)})`,
      );
    }

    let json;
    try {
      json = await res.json();
    } catch (err) {
      ctx.logger.warn(
        `QQ 音乐接口返回非 JSON 响应 [${reqLabel}] (HTTP ${res.status}, ${safeUrlForLog(usedUrl)})`,
      );
      throw new PluginError(
        "NETWORK_ERROR",
        `QQ 音乐接口返回非 JSON 响应 (HTTP ${res.status})`,
        { cause: err },
      );
    }

    if (json?.code === 104604) {
      ctx.logger.warn(`QQ 音乐网关触发限流 104604 [${reqLabel}]`);
      throw new PluginError("RATE_LIMITED", "QQ 音乐请求过于频繁，请稍后重试");
    }
    return json;
  }

  async function cgiCall(
    module,
    method,
    param = {},
    {
      platform = "desktop",
      sign = false,
      signal,
      commOverride = null,
      allowErrorCodes = null,
      requireLogin = false,
      anonymous = false,
      timeoutMs = 10000,
    } = {},
  ) {
    if (requireLogin && !(await hasSession())) {
      throw new PluginError("AUTH_REQUIRED", "请先在设置中登录 QQ 音乐账号");
    }

    const sendOnce = async (targetPlatform, skipAutoRefresh = false) => {
      const res = await cgiRaw(
        { req: { module, method, param } },
        {
          platform: targetPlatform,
          sign,
          signal,
          commOverride,
          skipAutoRefresh,
          anonymous,
          timeoutMs,
        },
      );
      return res?.req;
    };

    let usedPlatform = platform;
    let sub = await sendOnce(usedPlatform, false);

    // 若触发凭证失效且支持刷新，自动续期后重试一次
    if (
      !anonymous &&
      sub &&
      AUTH_ERROR_CODES.has(Number(sub.code)) &&
      (await hasSession())
    ) {
      const refreshed = await refreshCredential({ force: true, signal });
      if (refreshed?.musickey) {
        sub = await sendOnce(usedPlatform, true);
      }
    }

    // 部分接口（如 GetAlbumSongList）在 android/desktop 通道间存在错误码 104402/104403/10000 差异，自动切换通道兜底一次
    const firstCode = Number(sub?.code ?? -1);
    if (
      sub &&
      firstCode !== 0 &&
      !(allowErrorCodes && allowErrorCodes.includes(firstCode)) &&
      (PLATFORM_COMPAT_ERROR_CODES.has(firstCode) ||
        (usedPlatform === "desktop" && firstCode === 10000))
    ) {
      const altPlatform = usedPlatform === "android" ? "desktop" : "android";
      ctx.logger.warn(
        `QQ 音乐接口 ${module}.${method} 在 ${usedPlatform} 返回错误码 ${firstCode}，尝试切换 ${altPlatform} 通道重试`,
      );
      const retrySub = await sendOnce(altPlatform, true).catch(() => null);
      if (retrySub && Number(retrySub.code ?? -1) === 0) {
        usedPlatform = altPlatform;
        sub = retrySub;
      }
    }

    if (!sub || typeof sub !== "object") {
      ctx.logger.warn(
        `QQ 音乐接口 ${module}.${method} (platform=${usedPlatform}) 响应为空`,
      );
      throw new PluginError("NETWORK_ERROR", `QQ 音乐接口 ${module}.${method} 响应为空`);
    }

    const code = Number(sub.code ?? -1);
    if (code === 0) return sub.data ?? {};
    if (allowErrorCodes && allowErrorCodes.includes(code)) {
      return { __code: code, ...(sub.data && typeof sub.data === "object" ? sub.data : {}) };
    }
    ctx.logger.warn(
      `QQ 音乐接口 ${module}.${method} (platform=${usedPlatform}, sign=${sign}) 返回错误码 ${code}`,
    );
    if (AUTH_ERROR_CODES.has(code) || (requireLogin && PLATFORM_COMPAT_ERROR_CODES.has(code))) {
      throw new PluginError("AUTH_REQUIRED", "QQ 音乐登录已过期，请重新登录");
    }
    if (code === 104604) {
      throw new PluginError("RATE_LIMITED", "QQ 音乐接口风控限流，请稍后重试");
    }
    throw new PluginError(
      "NETWORK_ERROR",
      `QQ 音乐接口 ${method} 返回错误码 ${code}`,
    );
  }

  async function cgiBatch(reqs, opts = {}) {
    return cgiRaw(reqs, opts);
  }

  async function httpGet(url, { headers = {}, signal, timeoutMs = 12000, withAuth = false } = {}) {
    const cred = withAuth ? await getCredential() : null;
    const reqHeaders = {
      "User-Agent": WEB_UA,
      Referer: "https://y.qq.com/",
      ...headers,
    };
    if (withAuth && cred) {
      const cookie = buildCookieHeader(cred);
      if (cookie && !reqHeaders.Cookie) reqHeaders.Cookie = cookie;
    }
    try {
      return await ctx.http.fetch(url, {
        method: "GET",
        headers: reqHeaders,
        timeoutMs,
        signal,
      });
    } catch (err) {
      if (!signal?.aborted) {
        ctx.logger.warn(
          `QQ 音乐 GET 请求失败 (${safeUrlForLog(url)}): ${err?.code || "ERR"} ${err?.message || err}`,
        );
      }
      throw err;
    }
  }

  async function fetchProfileHomepageLegacy(cred, signal) {
    const gtk = cred?.musickey ? hash33(cred.musickey, 5381) : 5381;
    const uin = cred?.str_musicid || "0";
    const qs = new URLSearchParams({
      g_tk: String(gtk),
      format: "json",
      inCharset: "utf-8",
      outCharset: "utf-8",
      notice: "0",
      cid: "205360838",
      needNewCode: "0",
      loginUin: uin,
      hostUin: "0",
      userid: uin,
      reqfrom: "1",
    });
    const query = qs.toString();
    let res;
    try {
      res = await httpGet(`${LEGACY_PROFILE_URL}?${query}`, {
        signal,
        withAuth: true,
      });
    } catch {
      res = await httpGet(`${LEGACY_PROFILE_FALLBACK_URL}?${query}`, {
        signal,
        withAuth: true,
      });
    }
    const json = await res.json().catch(() => null);
    if (!json || Number(json.code) !== 0) return null;
    return json.data || null;
  }

  async function fetchAccountProfile({ forceRefresh = false, signal } = {}) {
    const cred = await getCredential();
    if (!cred?.str_musicid || !cred?.musickey) return null;

    if (!forceRefresh) {
      const cached = await ctx.storage.get(PROFILE_STORAGE_KEY);
      if (cached && cached.userId === cred.str_musicid) return cached;
    }

    // 并行验证登录态并获取昵称、头像、encryptUin、VIP 等级
    const [loginInfoRes, vipRes, legacyRes] = await Promise.allSettled([
      cgiCall(
        "music.UserInfo.userInfoServer",
        "GetLoginUserInfo",
        {},
        {
          platform: "android",
          signal,
          allowErrorCodes: [1000, 104400, 104401, 104403],
        },
      ),
      cgiCall(
        "VipLogin.VipLoginInter",
        "vip_login_base",
        {},
        {
          platform: "desktop",
          signal,
          allowErrorCodes: [1000, 104400, 104401, 104403],
        },
      ),
      fetchProfileHomepageLegacy(cred, signal),
    ]);

    const loginInfo =
      loginInfoRes.status === "fulfilled" ? loginInfoRes.value : null;
    const vipInfo = vipRes.status === "fulfilled" ? vipRes.value : null;
    const legacy = legacyRes.status === "fulfilled" ? legacyRes.value : null;

    const loginValid = Boolean(
      loginInfo &&
        !AUTH_ERROR_CODES.has(loginInfo.__code) &&
        !PLATFORM_COMPAT_ERROR_CODES.has(loginInfo.__code),
    );
    const legacyValid = Boolean(legacy?.creator);
    if (!loginValid && !legacyValid) {
      return null;
    }

    let encryptUin =
      cred.encryptUin ||
      legacy?.creator?.encrypt_uin ||
      loginInfo?.encrypt_uin ||
      loginInfo?.encryptUin ||
      "";
    let nickname =
      legacy?.creator?.nick ||
      loginInfo?.nick ||
      loginInfo?.nickname ||
      loginInfo?.userName ||
      "";
    let avatarUrl = upgradeHttps(
      legacy?.creator?.headpic ||
        loginInfo?.headurl ||
        loginInfo?.avatar ||
        loginInfo?.headImgUrl ||
        "",
    );

    // 若 encryptUin 可用但缺昵称/头像，补充拉取 UnifiedHomepageSrv.GetHomepageHeader
    if (encryptUin && (!nickname || !avatarUrl)) {
      const hp = await cgiCall(
        "music.UnifiedHomepage.UnifiedHomepageSrv",
        "GetHomepageHeader",
        { uin: encryptUin, IsQueryTabDetail: 1 },
        { platform: "android", signal },
      ).catch(() => null);
      const baseInfo = hp?.Info?.BaseInfo;
      if (baseInfo) {
        if (!nickname && baseInfo.Name) nickname = String(baseInfo.Name);
        if (!avatarUrl && baseInfo.Avatar) {
          avatarUrl = upgradeHttps(baseInfo.Avatar);
        }
        if (!encryptUin && baseInfo.EncryptedUin) {
          encryptUin = String(baseInfo.EncryptedUin);
        }
      }
    }

    // 回填最新 encryptUin 到加密凭据，方便后续获取收藏歌单与红心歌曲
    if (encryptUin && encryptUin !== cred.encryptUin) {
      await saveCredential({ ...cred, encryptUin }).catch(() => {});
    }

    const svip = Number(vipInfo?.svip || 0) > 0;
    const hugeVip = Number(vipInfo?.identity?.HugeVip || 0) > 0;
    const vip = Number(vipInfo?.identity?.vip || 0) > 0;
    const badge = svip
      ? "超级会员"
      : hugeVip
        ? "豪华绿钻"
        : vip
          ? "绿钻VIP"
          : undefined;

    const myFavDissId =
      legacy?.mymusic?.[0]?.id && Number(legacy.mymusic[0].id) > 0
        ? String(legacy.mymusic[0].id)
        : null;

    const normalized = {
      userId: cred.str_musicid,
      encryptUin,
      nickname: nickname || `QQ音乐用户 ${cred.str_musicid.slice(-4)}`,
      avatarUrl: avatarUrl || undefined,
      badge,
      svip,
      vip: svip || hugeVip || vip,
      myFavDissId,
    };

    await ctx.storage.set(PROFILE_STORAGE_KEY, normalized);
    return normalized;
  }

  async function getGuid() {
    const dev = await ensureDeviceMeta();
    return dev.guid;
  }

  return {
    getCredential,
    saveCredential,
    clearAuth,
    hasSession,
    refreshCredential,
    cgiCall,
    cgiBatch,
    httpGet,
    fetchAccountProfile,
    fetchProfileHomepageLegacy,
    getGuid,
  };
}
