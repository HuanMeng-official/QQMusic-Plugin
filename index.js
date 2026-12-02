// QQ 音乐 Dreamisle 插件入口（apiVersion: 1，零外部依赖 ESM）。
import { definePlugin, parseTrackUri, PluginError } from "dreamisle-plugin-sdk";
import {
  createQQMusicClient,
  normalizeCredentialFromLogin,
  parseCredentialFromCookie,
  upgradeHttps,
} from "./src/api.js";
import { decryptQrc, parseQQMusicLyrics } from "./src/qrc.js";
import { generateSearchId, hash33 } from "./src/sign.js";

const QUALITY_PROFILES = [
  {
    key: "master",
    prefix: "AI00",
    ext: ".flac",
    mimeType: "audio/flac",
    sdkQuality: "hires",
    codec: "FLAC",
    nominalBitrate: 2400000,
    defaultSampleRate: 192000,
    defaultBits: 24,
    sizeField: "sizeMaster",
  },
  {
    key: "atmos_2",
    prefix: "Q000",
    ext: ".flac",
    mimeType: "audio/flac",
    sdkQuality: "hires",
    codec: "FLAC",
    nominalBitrate: 1800000,
    defaultSampleRate: 96000,
    defaultBits: 24,
    sizeField: "sizeAtmos2",
  },
  {
    key: "flac",
    prefix: "F000",
    ext: ".flac",
    mimeType: "audio/flac",
    sdkQuality: "lossless",
    codec: "FLAC",
    nominalBitrate: 960000,
    defaultSampleRate: 44100,
    defaultBits: 16,
    sizeField: "sizeFlac",
  },
  {
    key: "mp3_320",
    prefix: "M800",
    ext: ".mp3",
    mimeType: "audio/mpeg",
    sdkQuality: "high",
    codec: "MP3",
    nominalBitrate: 320000,
    defaultSampleRate: 44100,
    sizeField: "size320",
  },
  {
    key: "ogg_320",
    prefix: "O800",
    ext: ".ogg",
    mimeType: "audio/ogg",
    sdkQuality: "high",
    codec: "OGG",
    nominalBitrate: 320000,
    defaultSampleRate: 44100,
    sizeField: "size320Ogg",
  },
  {
    key: "ogg_192",
    prefix: "O600",
    ext: ".ogg",
    mimeType: "audio/ogg",
    sdkQuality: "high",
    codec: "OGG",
    nominalBitrate: 192000,
    defaultSampleRate: 44100,
    sizeField: "size192Ogg",
  },
  {
    key: "mp3_128",
    prefix: "M500",
    ext: ".mp3",
    mimeType: "audio/mpeg",
    sdkQuality: "standard",
    codec: "MP3",
    nominalBitrate: 128000,
    defaultSampleRate: 44100,
    sizeField: "size128",
  },
  {
    key: "m4a_96",
    prefix: "C400",
    ext: ".m4a",
    mimeType: "audio/mp4",
    sdkQuality: "standard",
    codec: "AAC",
    nominalBitrate: 96000,
    defaultSampleRate: 44100,
    sizeField: "size96Aac",
  },
];

const QUALITY_BY_KEY = new Map(QUALITY_PROFILES.map((p) => [p.key, p]));
const SDK_QUALITY_FALLBACK = {
  standard: "mp3_128",
  high: "mp3_320",
  lossless: "flac",
  hires: "atmos_2",
};

const FALLBACK_CDN_HOST = "https://ws.stream.qqmusic.qq.com/";
const MY_FAV_PLAYLIST_ID = "my-fav";
const TOP_ID_PREFIX = "top-";
const DRAWER_SECTION_ID = "qqmusic-playlists";
const DRAWER_RADAR_ID = "__radar__";
const DRAWER_RADIO_ID = "__radio__";
const AUTO_SKIP_CODES = new Set(["VIP_REQUIRED", "GEO_BLOCKED", "NOT_FOUND"]);
const MAX_CONSECUTIVE_SKIPS = 5;
const SKIP_WINDOW_MS = 15000;
const TRACK_META_CACHE_MAX = 400;
const TRACK_META_CACHE_TTL_MS = 10 * 60 * 1000;
const WX_QR_EXPIRE_MS = 180 * 1000;

let ctx = null;
let api = null;
let unsubscribeConfig = null;

const trackMetaCache = new Map(); // mid -> { raw, fetchedAt }
const qrSessions = new Map(); // key(uuid) -> session state
let cachedDrawerPlaylists = [];
let activeDrawerItemId = null;
let likedSongIdCache = { userId: null, ids: new Set(), fetchedAt: 0 };
let lastDetailContext = null; // { kind: 'comments' | 'simi', songId, track, tracks? }
let skipGuard = { count: 0, windowStart: 0, lastUri: "" };
let radioRefillInFlight = false;
let radarPageCursor = 1;

function stripHtmlTags(s) {
  if (typeof s !== "string") return "";
  return s.replace(/<\/?em>/gi, "").trim();
}

function buildAlbumCoverUrl(pmidOrMid, size = 800) {
  const clean = typeof pmidOrMid === "string" ? pmidOrMid.trim() : "";
  if (!clean || /^0+$/.test(clean)) return null;
  return `https://y.gtimg.cn/music/photo_new/T002R${size}x${size}M000${clean}.jpg`;
}

function normalizeQQCoverUrl(rawUrl) {
  const url = upgradeHttps(rawUrl);
  if (!url) return null;
  if (url.includes("default_pic") || url.includes("album_300_null")) return null;
  return url;
}

function toSonglistWriteType(songType) {
  const n = Number(songType || 0);
  if (n === 0 || n === 1) return 0;
  if (n === 5 || n === 111 || n === 112 || n === 113) return n;
  return 1;
}

function extractRawSong(entry) {
  if (!entry || typeof entry !== "object") return null;
  return entry.songInfo || entry.track || entry.Track || entry;
}

function isSongPlayable(rawEntry, { allowVipTrial, isVip }) {
  const raw = extractRawSong(rawEntry);
  if (!raw) return false;
  const sw = raw.action?.switch;
  if (sw !== undefined && sw !== null && Number(sw) === 0) return false;
  const payPlay = Number(raw.pay?.pay_play ?? raw.pay?.payplay ?? 0);
  if (payPlay === 1) {
    const payMonth = Number(raw.pay?.pay_month ?? raw.pay?.paymonth ?? 0);
    const payStatus = Number(raw.pay?.pay_status ?? 0);
    // 需单独购买的数字专辑且未购买
    if (payMonth === 0 && payStatus === 0) {
      return Boolean(allowVipTrial && Number(raw.file?.size_try || 0) > 0);
    }
    if (!isVip && !allowVipTrial) return false;
  }
  return true;
}

async function getPlayabilityConfig() {
  const cfg = (await ctx?.config?.getAll()) || {};
  const profile = await api
    ?.fetchAccountProfile({ forceRefresh: false })
    .catch(() => null);
  return {
    filterUnplayable: cfg.filterUnplayable === true,
    allowVipTrial: cfg.allowVipTrial === true,
    isVip: Boolean(profile?.vip),
  };
}

function mapSongToTrack(rawEntry, fallbackArtworkUrl = null) {
  const raw = extractRawSong(rawEntry);
  if (!raw) return null;

  const songMid = typeof raw.mid === "string" && raw.mid.trim()
    ? raw.mid.trim()
    : typeof raw.songmid === "string" && raw.songmid.trim()
      ? raw.songmid.trim()
      : "";
  const songId = Number(raw.id ?? raw.songid ?? 0);
  const trackId = songMid || (songId > 0 ? String(songId) : "");
  if (!trackId) return null;

  const title =
    stripHtmlTags(raw.title || raw.name || raw.songname || "") || trackId;
  const singers = Array.isArray(raw.singer)
    ? raw.singer
    : Array.isArray(raw.singers)
      ? raw.singers
      : [];
  const artistName =
    singers
      .map((s) => stripHtmlTags(s?.name || s?.title || ""))
      .filter(Boolean)
      .join(" / ") || "未知歌手";

  const albumObj = raw.album && typeof raw.album === "object" ? raw.album : null;
  const albumName = stripHtmlTags(
    albumObj?.title || albumObj?.name || raw.albumname || "",
  );
  const albumMid = String(albumObj?.mid || raw.albummid || "").trim();
  const albumPmid = String(albumObj?.pmid || "").trim();
  const albumId = Number(albumObj?.id || raw.albumid || 0);

  const file = raw.file && typeof raw.file === "object" ? raw.file : {};
  const mediaMid = String(
    file.media_mid || raw.strMediaMid || songMid || "",
  ).trim();
  const sizeNew = Array.isArray(file.size_new) ? file.size_new : [];
  const vs = Array.isArray(raw.vs) ? raw.vs : [];

  const artworkUrl =
    buildAlbumCoverUrl(albumPmid || albumMid, 800) ||
    normalizeQQCoverUrl(fallbackArtworkUrl) ||
    (vs[1] && typeof vs[1] === "string" && vs[1].length > 5
      ? `https://y.gtimg.cn/music/photo_new/T062R800x800M000${vs[1]}.jpg`
      : null);

  const interval = Number(raw.interval ?? 0);
  const timePublic = String(raw.time_public || albumObj?.time_public || "");
  const yearMatch = /^(\d{4})/.exec(timePublic);
  const year = yearMatch ? Number(yearMatch[1]) : null;

  const qualities = [];
  if (Number(sizeNew[0] || 0) > 0 || Number(sizeNew[1] || 0) > 0 || Number(file.size_hires || 0) > 0) {
    qualities.push("hires");
  }
  if (Number(file.size_flac || 0) > 0) qualities.push("lossless");
  if (
    Number(file.size_320mp3 || 0) > 0 ||
    Number(sizeNew[3] || 0) > 0 ||
    Number(file.size_192ogg || 0) > 0
  ) {
    qualities.push("high");
  }
  if (Number(file.size_128mp3 || 0) > 0 || Number(file.size_96aac || 0) > 0) {
    qualities.push("standard");
  }

  return {
    id: trackId,
    title,
    artist: artistName,
    album: albumName || null,
    duration: Number.isFinite(interval) && interval > 0 ? Math.round(interval) : null,
    trackNo:
      Number.isInteger(raw.index_album) && raw.index_album > 0
        ? raw.index_album
        : null,
    discNo:
      Number.isInteger(raw.index_cd) && raw.index_cd >= 0
        ? raw.index_cd + 1
        : null,
    year: year && year > 1900 && year < 2200 ? year : null,
    artworkUrl,
    qualities: qualities.length > 0 ? qualities : undefined,
    extra: {
      songId: songId > 0 ? songId : null,
      songMid: songMid || null,
      mediaMid: mediaMid || null,
      songType: Number(raw.type || 0),
      albumMid: albumMid || null,
      albumPmid: albumPmid || null,
      albumId: albumId > 0 ? albumId : null,
      payPlay: Number(raw.pay?.pay_play ?? raw.pay?.payplay ?? 0),
      payMonth: Number(raw.pay?.pay_month ?? raw.pay?.paymonth ?? 0),
      sizeMaster: Number(sizeNew[0] || 0),
      sizeAtmos2: Number(sizeNew[1] || 0),
      sizeFlac: Number(file.size_flac || 0),
      size320Ogg: Number(sizeNew[3] || 0),
      size320: Number(file.size_320mp3 || 0),
      size192Ogg: Number(file.size_192ogg || 0),
      size128: Number(file.size_128mp3 || 0),
      size96Aac: Number(file.size_96aac || 0),
      sizeTry: Number(file.size_try || 0),
      hiresSample: Number(file.hires_sample || 0),
      hiresBitdepth: Number(file.hires_bitdepth || 0),
      vs0: typeof vs[0] === "string" && vs[0] ? vs[0] : null,
    },
  };
}

function mapAlbum(raw) {
  if (!raw || typeof raw !== "object") return null;
  const mid = String(raw.albumMID || raw.albumMid || raw.mid || "").trim();
  const numId = Number(raw.albumID ?? raw.albumId ?? raw.id ?? 0);
  const id = mid || (numId > 0 ? String(numId) : "");
  if (!id) return null;

  const title =
    stripHtmlTags(raw.albumName || raw.name || raw.title || "") || id;
  const singerList = Array.isArray(raw.singers)
    ? raw.singers
    : Array.isArray(raw.singer_list)
      ? raw.singer_list
      : Array.isArray(raw.v_singer)
        ? raw.v_singer
        : [];
  const artistName =
    stripHtmlTags(raw.singerName || "") ||
    singerList
      .map((s) => stripHtmlTags(s?.name || s?.title || ""))
      .filter(Boolean)
      .join(" / ") ||
    "未知歌手";

  const pmid = String(raw.photo?.pic_mid || raw.pmid || mid || "").trim();
  const artworkUrl =
    buildAlbumCoverUrl(pmid, 500) ||
    normalizeQQCoverUrl(raw.albumPic || raw.picUrl || null);

  const pubStr = String(raw.publicTime || raw.release_time || raw.publishDate || "");
  let year = null;
  const ym = /^(\d{4})/.exec(pubStr);
  if (ym) {
    year = Number(ym[1]);
  } else if (Number.isFinite(raw.pubtime) && raw.pubtime > 100000) {
    year = new Date(raw.pubtime * 1000).getFullYear();
  }

  const rawCount = raw.song_count ?? raw.songnum ?? raw.trackCount ?? raw.ex?.track_nums;
  const trackCount =
    Number.isInteger(Number(rawCount)) && Number(rawCount) > 0
      ? Number(rawCount)
      : null;

  return {
    id,
    title,
    artist: artistName,
    year: year && year > 1900 && year < 2200 ? year : null,
    artworkUrl,
    trackCount,
    description:
      typeof raw.desc === "string" && raw.desc.trim()
        ? raw.desc.trim().slice(0, 300)
        : null,
  };
}

function mapPlaylist(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(
    raw.dissid ?? raw.tid ?? raw.content_id ?? raw.id ?? "",
  ).trim();
  if (!id || id === "0") return null;

  const title =
    stripHtmlTags(raw.dissname || raw.title || raw.dirName || raw.name || "") ||
    id;
  const creator =
    stripHtmlTags(
      raw.creator?.name ||
        raw.creator?.nick ||
        raw.nickname ||
        raw.nick ||
        raw.username ||
        "",
    ) || null;
  const artworkUrl = normalizeQQCoverUrl(
    raw.imgurl ||
      raw.cover?.default_url ||
      raw.cover ||
      raw.logo ||
      raw.picurl ||
      raw.bigpicUrl ||
      raw.albumPicUrl ||
      null,
  );
  const rawCount =
    raw.song_count ?? raw.song_cnt ?? raw.songnum ?? raw.songNum ?? raw.total_song_num;
  const trackCount =
    rawCount !== undefined && rawCount !== null && Number.isInteger(Number(rawCount)) && Number(rawCount) >= 0
      ? Number(rawCount)
      : null;
  const desc = stripHtmlTags(raw.introduction || raw.desc || "");

  return {
    id,
    title,
    creator,
    artworkUrl,
    trackCount,
    description: desc ? desc.slice(0, 300) : null,
  };
}

function normalizeMatchText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[\s\-_()（）[\]【】'"`·.,!?]+/g, "");
}

function cacheTrackRaw(raw) {
  const song = extractRawSong(raw);
  if (!song) return;
  const key = String(song.mid || song.id || "").trim();
  if (!key) return;
  trackMetaCache.delete(key);
  trackMetaCache.set(key, { raw: song, fetchedAt: Date.now() });
  if (trackMetaCache.size > TRACK_META_CACHE_MAX) {
    const oldest = trackMetaCache.keys().next().value;
    trackMetaCache.delete(oldest);
  }
}

async function fetchTrackMetaByIdOrMid(idOrMid, signal) {
  const key = String(idOrMid || "").trim();
  if (!key) return null;
  const cached = trackMetaCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < TRACK_META_CACHE_TTL_MS) {
    return cached.raw;
  }

  const isNumeric = /^\d+$/.test(key);
  const param = {
    ctx: 0,
    client: 1,
    types: [0],
    modify_stamp: [0],
    ...(isNumeric ? { ids: [Number(key)] } : { mids: [key] }),
  };

  try {
    const data = await api.cgiCall(
      "music.trackInfo.UniformRuleCtrl",
      "CgiGetTrackInfo",
      param,
      { platform: "desktop", signal },
    );
    const track = Array.isArray(data?.tracks) ? data.tracks[0] : null;
    if (track) {
      cacheTrackRaw(track);
      return track;
    }
  } catch {}

  try {
    const detail = await api.cgiCall(
      "music.pf_song_detail_svr",
      "get_song_detail_yqq",
      isNumeric ? { song_id: Number(key) } : { song_mid: key },
      { platform: "web", signal },
    );
    const track = detail?.track_info;
    if (track) {
      cacheTrackRaw(track);
      return track;
    }
  } catch {}

  return null;
}

async function searchDesktop(query, searchType, { page = 1, pageSize = 30, signal } = {}) {
  const q = String(query || "").trim();
  if (!q) return { body: {}, meta: {} };
  const limit = Math.min(50, Math.max(1, Number(pageSize) || 30));
  const pageNum = Math.max(1, Number(page) || 1);
  const data = await api.cgiCall(
    "music.search.SearchCgiService",
    "DoSearchForQQMusicDesktop",
    {
      search_id: generateSearchId(),
      query: q,
      search_type: searchType,
      page_num: pageNum,
      num_per_page: limit,
    },
    { platform: "desktop", sign: true, signal },
  );
  return {
    body: data?.body || {},
    meta: data?.meta || {},
    limit,
    pageNum,
  };
}

async function findCandidateQQTracks(
  query,
  signal,
  { requireArtwork = false, preferPlayable = false } = {},
) {
  const title = String(query?.title || "").trim();
  if (!title) return [];
  const artist = String(query?.artist || "").trim();
  const searchStr =
    artist && artist !== "Unknown" && artist !== "未知歌手"
      ? `${title} ${artist}`
      : title;

  const { body } = await searchDesktop(searchStr, 0, {
    page: 1,
    pageSize: 10,
    signal,
  });
  const rawList = Array.isArray(body?.song?.list) ? body.song.list : [];
  let candidates = rawList
    .map((raw) => {
      cacheTrackRaw(raw);
      return mapSongToTrack(raw);
    })
    .filter(Boolean);

  if (requireArtwork) {
    candidates = candidates.filter((c) => Boolean(c.artworkUrl));
  }
  if (candidates.length === 0) return [];

  const wantTitle = normalizeMatchText(title);
  const wantArtist = normalizeMatchText(artist);
  const wantDur = Number.isFinite(query?.duration) ? query.duration : null;

  const scored = candidates.map((c) => {
    let score = 0;
    const cTitle = normalizeMatchText(c.title);
    const cArtist = normalizeMatchText(c.artist);
    if (cTitle === wantTitle) score += 50;
    else if (cTitle.includes(wantTitle) || wantTitle.includes(cTitle)) {
      score += 25;
    }
    if (
      wantArtist &&
      (cArtist.includes(wantArtist) || wantArtist.includes(cArtist))
    ) {
      score += 30;
    }
    if (wantDur && c.duration) {
      const diff = Math.abs(wantDur - c.duration);
      if (diff <= 3) score += 20;
      else if (diff <= 8) score += 10;
    }
    if (c.artworkUrl) score += 5;
    if (c.extra?.payPlay === 0) score += preferPlayable ? 15 : 4;
    return { track: c, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.filter((item) => item.score >= 25).map((item) => item.track);
}

async function findBestQQTrack(query, signal, opts = {}) {
  const ranked = await findCandidateQQTracks(query, signal, opts);
  return ranked[0] || null;
}

async function fetchLyricsForSong({ songId, songMid, songType = 1 }, signal) {
  // 优先走 PlayLyricInfo 获取加密 QRC 逐字歌词 + 翻译 + 罗马音
  try {
    const param = {
      crypt: 1,
      lrc_t: 0,
      qrc: 1,
      qrc_t: 0,
      roma: 1,
      roma_t: 0,
      trans: 1,
      trans_t: 0,
      type: Number(songType) || 1,
      ...(songId > 0 ? { songId: Number(songId) } : { songMid }),
    };
    const data = await api.cgiCall(
      "music.musichallSong.PlayLyricInfo",
      "GetPlayLyricInfo",
      param,
      { platform: "desktop", signal },
    );
    const lyricDec = decryptQrc(data?.lyric || "");
    const transDec = decryptQrc(data?.trans || "");
    const romaDec = decryptQrc(data?.roma || "");
    const parsed = parseQQMusicLyrics({
      lyric: lyricDec,
      trans: transDec,
      roma: romaDec,
    });
    if (parsed) return parsed;
  } catch {}

  // 回退走传统 fcg_query_lyric_new.fcg 获取明文 LRC + 译文
  if (songMid) {
    try {
      const cred = await api.getCredential();
      const gtk = cred?.musickey ? hash33(cred.musickey, 5381) : 5381;
      const qs = new URLSearchParams({
        songmid: songMid,
        format: "json",
        nobase64: "1",
        g_tk: String(gtk),
      });
      const res = await api.httpGet(
        `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?${qs.toString()}`,
        { signal, withAuth: true },
      );
      const json = await res.json().catch(() => null);
      if (json && (json.lyric || json.trans)) {
        const parsed = parseQQMusicLyrics({
          lyric: json.lyric || "",
          trans: json.trans || "",
        });
        if (parsed) return parsed;
      }
    } catch {}
  }

  return null;
}

const NATIVE_MIME_CASCADE_KEYS = [
  "master",
  "atmos_2",
  "flac",
  "mp3_320",
  "mp3_128",
  "m4a_96",
];
const ALLOWED_CDN_HOST_RE = /\.(?:tc\.qq\.com|qqmusic\.qq\.com)$/i;

function buildQualityCascade(preferredKey) {
  // QQ CDN 对 OGG 流返回非标准 Content-Type: audio/x-ogg，Chromium 兼容度不及标准 MP3/FLAC/M4A；
  // 除非用户显式选择 OGG 档位，否则优先沿 FLAC → MP3 320 → MP3 128 → M4A 96 降级，OGG 仅作末位兜底。
  if (preferredKey === "ogg_320") {
    return ["ogg_320", "mp3_320", "ogg_192", "mp3_128", "m4a_96"]
      .map((k) => QUALITY_BY_KEY.get(k))
      .filter(Boolean);
  }
  if (preferredKey === "ogg_192") {
    return ["ogg_192", "mp3_128", "m4a_96"]
      .map((k) => QUALITY_BY_KEY.get(k))
      .filter(Boolean);
  }
  const startIdx = NATIVE_MIME_CASCADE_KEYS.indexOf(preferredKey);
  const idx = startIdx >= 0 ? startIdx : NATIVE_MIME_CASCADE_KEYS.indexOf("flac");
  const primary = NATIVE_MIME_CASCADE_KEYS.slice(idx);
  const tail = ["ogg_320", "ogg_192"].filter((k) => !primary.includes(k));
  return [...primary, ...tail].map((k) => QUALITY_BY_KEY.get(k)).filter(Boolean);
}

function pickBestCdnBase(sipList) {
  if (Array.isArray(sipList)) {
    const allowed = [];
    for (const raw of sipList) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const upgraded = upgradeHttps(raw.trim());
      if (!upgraded) continue;
      try {
        const u = new URL(upgraded);
        if (!ALLOWED_CDN_HOST_RE.test(u.hostname)) continue;
        allowed.push({
          host: u.hostname.toLowerCase(),
          base: upgraded.endsWith("/") ? upgraded : `${upgraded}/`,
        });
      } catch {}
    }
    const isIpv6Tagged = (host) => /(?:^|[.-])(?:u|c|ws|sjy|dl|amobile|stream)?6\./i.test(host);
    const preferred =
      allowed.find((x) => x.host === "aqqmusic.tc.qq.com") ||
      allowed.find(
        (x) => x.host.endsWith(".stream.qqmusic.qq.com") && !isIpv6Tagged(x.host),
      ) ||
      allowed.find((x) => !isIpv6Tagged(x.host)) ||
      allowed[0];
    if (preferred) return preferred.base;
  }
  return FALLBACK_CDN_HOST;
}

function computeStreamBitrate(profile, fileSizeBytes, durationSec) {
  if (
    Number.isFinite(fileSizeBytes) &&
    fileSizeBytes > 0 &&
    Number.isFinite(durationSec) &&
    durationSec > 5
  ) {
    const calc = Math.round((fileSizeBytes * 8) / durationSec);
    if (calc >= 32000 && calc <= 15000000) return calc;
  }
  return profile.nominalBitrate;
}

async function resolveStreamForTrack(track, { quality, signal } = {}) {
  const idOrMid = String(track?.id || "").trim();
  if (!idOrMid) throw new PluginError("NOT_FOUND", "无效的 QQ 音乐曲目 ID");

  let extra = track?.extra && typeof track.extra === "object" ? { ...track.extra } : {};
  let songMid = String(extra.songMid || (!/^\d+$/.test(idOrMid) ? idOrMid : "")).trim();
  let mediaMid = String(extra.mediaMid || "").trim();
  let durationSec = Number(track?.duration || 0);

  if (!songMid || !mediaMid) {
    const hydrated = await fetchTrackMetaByIdOrMid(idOrMid, signal);
    if (hydrated) {
      const mapped = mapSongToTrack(hydrated);
      if (mapped?.extra) {
        extra = { ...mapped.extra, ...extra };
        songMid = mapped.extra.songMid || songMid;
        mediaMid = mapped.extra.mediaMid || mediaMid;
        if (!durationSec && mapped.duration) durationSec = mapped.duration;
      }
    }
  }

  if (!songMid) {
    throw new PluginError("NOT_FOUND", "未能获取该曲目的 QQ 音乐 songMid");
  }
  if (!mediaMid) mediaMid = songMid;

  const cfg = (await ctx.config.getAll()) || {};
  const preferredKey = QUALITY_BY_KEY.has(cfg.quality)
    ? cfg.quality
    : SDK_QUALITY_FALLBACK[quality] || "flac";
  const allowVipTrial = cfg.allowVipTrial === true;
  const cascade = buildQualityCascade(preferredKey);

  // 过滤已知文件大小为 0 的档位（当且仅当该曲目存在明确大小信息且至少保留 mp3_128 / m4a_96 兜底）
  const hasAnySizeInfo = QUALITY_PROFILES.some((p) => Number(extra[p.sizeField] || 0) > 0);
  const candidates = cascade.filter((p) => {
    if (!hasAnySizeInfo) return true;
    if (p.key === "mp3_128" || p.key === "m4a_96") return true;
    return Number(extra[p.sizeField] || 0) > 0;
  });

  const cred = await api.getCredential();
  const guid = await api.getGuid();
  const songType = Number(extra.songType || 0);

  // 一次批量向 UrlGetVkey 申请所有候选音质，避免多轮串行 RTT；
  // 若签名网关（musics.fcg）网络/风控失败，自动回退 musicu.fcg，且凭据失效时回退游客通道保障免费曲目可播。
  const filenames = candidates.map((p) => `${p.prefix}${mediaMid}${p.ext}`);
  const songmids = candidates.map(() => songMid);
  const songtypes = candidates.map(() => songType);

  const resolveDeadline = Date.now() + 14000;
  const remainingTimeoutMs = () => Math.max(3000, Math.min(8000, resolveDeadline - Date.now()));
  const hasBudgetForFallback = (err) => {
    if (signal?.aborted) return false;
    // 主/备网关都已因纯网络超时失败时，再串行尝试无签名/游客通道只会白白放大弱网阻塞时间
    if (err?.code === "TIMEOUT" && resolveDeadline - Date.now() <= 4000) return false;
    return resolveDeadline - Date.now() > 2500;
  };

  const requestVkey = async ({
    files,
    mids,
    types,
    useSign = true,
    anonymous = false,
  }) =>
    api.cgiCall(
      "music.vkey.GetVkey",
      "UrlGetVkey",
      {
        uin: !anonymous && cred?.str_musicid ? cred.str_musicid : "0",
        filename: files,
        guid,
        songmid: mids,
        songtype: types,
        loginflag: !anonymous && cred?.musickey ? 1 : 0,
        platform: "20",
        ctx: 0,
      },
      {
        platform: "desktop",
        sign: useSign,
        signal,
        anonymous,
        timeoutMs: remainingTimeoutMs(),
      },
    );

  let vkeyData;
  try {
    vkeyData = await requestVkey({
      files: filenames,
      mids: songmids,
      types: songtypes,
      useSign: true,
      anonymous: false,
    });
  } catch (err) {
    if (!hasBudgetForFallback(err)) throw err;
    ctx.logger.warn(
      `UrlGetVkey 主通道失败 (${songMid}): ${err?.code || "ERR"} ${err?.message || err}，尝试回退无签名通道`,
    );
    try {
      vkeyData = await requestVkey({
        files: filenames,
        mids: songmids,
        types: songtypes,
        useSign: false,
        anonymous: false,
      });
    } catch (fallbackErr) {
      if (!cred?.musickey || !hasBudgetForFallback(fallbackErr)) throw fallbackErr;
      ctx.logger.warn(
        `UrlGetVkey 账号通道失败 (${songMid}): ${fallbackErr?.code || "ERR"} ${fallbackErr?.message || fallbackErr}，回退访客通道尝试免费流`,
      );
      vkeyData = await requestVkey({
        files: filenames,
        mids: songmids,
        types: songtypes,
        useSign: false,
        anonymous: true,
      });
    }
  }

  const midurlinfo = Array.isArray(vkeyData?.midurlinfo) ? vkeyData.midurlinfo : [];
  const sipBase = pickBestCdnBase(vkeyData?.sip);

  // 优先匹配首个返回有效非试听 purl 的最高音质档位
  for (let i = 0; i < candidates.length; i++) {
    const info = midurlinfo[i];
    const purl = typeof info?.purl === "string" ? info.purl.trim() : "";
    if (!purl) continue;
    // 跳过加密流（若意外返回 .mflac / .mgg 且携带 ekey）
    if (info.ekey && /\.(?:mflac|mgg|mmp4|mnac)(?:\?|$)/i.test(purl)) continue;
    const isTrialUrl = /(?:^|\/)(?:RS02|O802)/i.test(purl);
    if (isTrialUrl && !allowVipTrial) continue;

    const prof = candidates[i];
    const fullUrl = /^https?:\/\//i.test(purl)
      ? upgradeHttps(purl) || purl
      : `${sipBase}${purl.replace(/^\/+/, "")}`;
    const sizeBytes = Number(extra[prof.sizeField] || 0);
    const sampleRate =
      (prof.key === "master" || prof.key === "atmos_2") &&
      Number(extra.hiresSample || 0) > 0
        ? Number(extra.hiresSample)
        : prof.defaultSampleRate;
    const bitsPerSample =
      (prof.key === "master" || prof.key === "atmos_2") &&
      Number(extra.hiresBitdepth || 0) > 0
        ? Number(extra.hiresBitdepth)
        : prof.defaultBits;

    return {
      url: fullUrl,
      headers: {
        Referer: "https://y.qq.com/",
      },
      mimeType: prof.mimeType,
      quality: prof.sdkQuality,
      bitrate: computeStreamBitrate(prof, sizeBytes, durationSec),
      sampleRate,
      ...(bitsPerSample ? { bitsPerSample } : {}),
      codec: prof.codec,
      expiresAt: Date.now() + 18 * 60 * 1000,
    };
  }

  // 允许 VIP 试听时，尝试拉取 RS02 试听片段或 opi30surl
  if (allowVipTrial) {
    const opi30 = midurlinfo.find((x) => typeof x?.opi30surl === "string" && x.opi30surl.trim())?.opi30surl;
    if (opi30) {
      const trialUrl = /^https?:\/\//i.test(opi30)
        ? upgradeHttps(opi30) || opi30
        : `${sipBase}${opi30.replace(/^\/+/, "")}`;
      return {
        url: trialUrl,
        headers: { Referer: "https://y.qq.com/" },
        mimeType: "audio/mpeg",
        quality: "standard",
        bitrate: 128000,
        sampleRate: 44100,
        codec: "MP3",
        expiresAt: Date.now() + 10 * 60 * 1000,
      };
    }

    const tryMid = extra.vs0 || mediaMid;
    if (tryMid) {
      const tryData = await requestVkey({
        files: [`RS02${tryMid}.mp3`],
        mids: [songMid],
        types: [songType],
        useSign: true,
        anonymous: false,
      })
        .catch(() =>
          requestVkey({
            files: [`RS02${tryMid}.mp3`],
            mids: [songMid],
            types: [songType],
            useSign: false,
            anonymous: false,
          }),
        )
        .catch(() => null);
      const tryPurl = tryData?.midurlinfo?.[0]?.purl;
      if (typeof tryPurl === "string" && tryPurl.trim()) {
        const tryBase = pickBestCdnBase(tryData?.sip);
        return {
          url: /^https?:\/\//i.test(tryPurl)
            ? upgradeHttps(tryPurl) || tryPurl
            : `${tryBase}${tryPurl.replace(/^\/+/, "")}`,
          headers: { Referer: "https://y.qq.com/" },
          mimeType: "audio/mpeg",
          quality: "standard",
          bitrate: 128000,
          sampleRate: 44100,
          codec: "MP3",
          expiresAt: Date.now() + 10 * 60 * 1000,
        };
      }
    }
  }

  const firstRes = Number(midurlinfo[0]?.result || 0);
  ctx.logger.warn(
    `QQ 音乐曲目 ${songMid} 未返回可用播放直链 (payPlay=${extra.payPlay ?? "?"}, payMonth=${extra.payMonth ?? "?"}, result=${firstRes})`,
  );
  if (extra.payPlay === 1 || firstRes === 104003) {
    if (extra.payMonth === 0 && extra.payPlay === 1) {
      throw new PluginError("VIP_REQUIRED", "该歌曲需要单独购买数字专辑");
    }
    throw new PluginError("VIP_REQUIRED", "该歌曲需要 QQ 音乐绿钻 / 超级会员权限");
  }
  throw new PluginError("GEO_BLOCKED", "该歌曲暂无版权或无法获取播放链接");
}

async function fetchUserPlaylistsInternal(signal) {
  const profile = await api.fetchAccountProfile({ forceRefresh: false, signal });
  if (!profile) {
    throw new PluginError("AUTH_REQUIRED", "请先在设置中登录 QQ 音乐账号");
  }

  const seen = new Set();
  const out = [];
  const pushUnique = (pl) => {
    if (!pl || !pl.id || seen.has(pl.id)) return;
    seen.add(pl.id);
    out.push(pl);
  };

  // 首项固定放置「我喜欢」歌单（dirid=201，登录用户通用）
  const favId = profile.myFavDissId || MY_FAV_PLAYLIST_ID;
  pushUnique({
    id: favId,
    title: "我喜欢",
    creator: profile.nickname,
    artworkUrl: profile.avatarUrl || null,
    trackCount: null,
    description: "QQ 音乐红心收藏歌曲",
  });

  const tasks = [
    api.cgiCall(
      "music.musicasset.PlaylistBaseRead",
      "GetPlaylistByUin",
      { uin: profile.userId },
      { platform: "android", signal },
    ),
  ];
  if (profile.encryptUin) {
    tasks.push(
      api.cgiCall(
        "music.musicasset.PlaylistFavRead",
        "CgiGetPlaylistFavInfo",
        { uin: profile.encryptUin, offset: 0, size: 100 },
        { platform: "android", signal },
      ),
    );
  }

  const [createdRes, favRes] = await Promise.allSettled(tasks);
  if (createdRes?.status === "fulfilled") {
    const list = Array.isArray(createdRes.value?.v_playlist)
      ? createdRes.value.v_playlist
      : [];
    for (const item of list) {
      if (item?.invalid) continue;
      // dirId === 201 即「我喜欢」，更新首项元数据并保留其真实 tid
      if (Number(item?.dirId) === 201) {
        const realTid = String(item.tid || item.dissid || "");
        const updated = {
          id: realTid && realTid !== "0" ? realTid : favId,
          title: item.dirName || item.title || "我喜欢",
          creator: item.nick || profile.nickname,
          artworkUrl:
            normalizeQQCoverUrl(item.picUrl || item.bigpicUrl || item.albumPicUrl) ||
            profile.avatarUrl ||
            null,
          trackCount: Number.isInteger(Number(item.songNum))
            ? Number(item.songNum)
            : null,
          description: "QQ 音乐红心收藏歌曲",
        };
        if (out.length > 0) {
          seen.delete(out[0].id);
          out[0] = updated;
          seen.add(updated.id);
        }
        continue;
      }
      const mapped = mapPlaylist({
        ...item,
        dissid: item.tid || item.dissid || item.id,
        title: item.dirName || item.title,
        song_cnt: item.songNum ?? item.song_cnt,
        picurl: item.picUrl || item.bigpicUrl || item.albumPicUrl,
      });
      pushUnique(mapped);
    }
  }

  if (favRes?.status === "fulfilled") {
    const list = Array.isArray(favRes.value?.v_list) ? favRes.value.v_list : [];
    for (const item of list) {
      const mapped = mapPlaylist({
        ...item,
        dissid: item.tid || item.dissid || item.id,
        title: item.title || item.dirName,
        song_cnt: item.songnum ?? item.songNum ?? item.song_cnt,
        picurl: item.picurl || item.picUrl || item.albumPicUrl,
      });
      pushUnique(mapped);
    }
  }

  // 若主网关仅拿到「我喜欢」，再尝试兼容接口补充创建歌单
  if (out.length <= 1) {
    const cred = await api.getCredential();
    const legacy = await api
      .fetchProfileHomepageLegacy(cred, signal)
      .catch(() => null);
    const mydiss = Array.isArray(legacy?.mydiss?.list) ? legacy.mydiss.list : [];
    for (const item of mydiss) {
      const mapped = mapPlaylist({
        dissid: item.dissid,
        title: item.title,
        creator: profile.nickname,
        picurl: item.picurl,
        song_cnt: Number(String(item.subtitle || "").match(/\d+/)?.[0] || 0) || null,
      });
      pushUnique(mapped);
    }
  }

  return out;
}

async function fetchRadarTracks({ page = 1, signal } = {}) {
  const [data, playCfg] = await Promise.all([
    api.cgiCall(
      "music.recommend.TrackRelationServer",
      "GetRadarSong",
      { Page: page, ReqType: 0, FavSongs: [], EntranceSongs: [] },
      { platform: "android", signal },
    ),
    getPlayabilityConfig(),
  ]);
  const rawList = (Array.isArray(data?.VecSongs) ? data.VecSongs : [])
    .map((x) => x?.Track || x)
    .filter(Boolean);
  for (const s of rawList) cacheTrackRaw(s);
  const filtered = playCfg.filterUnplayable
    ? rawList.filter((s) => isSongPlayable(s, playCfg))
    : rawList;
  return filtered.map((s) => mapSongToTrack(s)).filter(Boolean);
}

async function fetchRadioTracks({ signal } = {}) {
  const playCfg = await getPlayabilityConfig();
  let rawList = [];

  // 优先调用猜你喜欢电台（登录态下效果最佳）；未登录或失败时自动回退雷达推荐流
  try {
    if (await api.hasSession()) {
      const data = await api.cgiCall(
        "music.radioProxy.MbTrackRadioSvr",
        "get_radio_track",
        { id: 99, num: 8, from: 0, scene: 0, song_ids: [] },
        { platform: "android", signal },
      );
      if (Array.isArray(data?.tracks) && data.tracks.length > 0) {
        rawList = data.tracks;
      }
    }
  } catch {}

  if (rawList.length === 0) {
    const data = await api.cgiCall(
      "music.recommend.TrackRelationServer",
      "GetRadarSong",
      { Page: radarPageCursor++, ReqType: 0, FavSongs: [], EntranceSongs: [] },
      { platform: "android", signal },
    );
    if (radarPageCursor > 20) radarPageCursor = 1;
    rawList = (Array.isArray(data?.VecSongs) ? data.VecSongs : [])
      .map((x) => x?.Track || x)
      .filter(Boolean);
  }

  for (const s of rawList) cacheTrackRaw(s);
  const filtered = playCfg.filterUnplayable
    ? rawList.filter((s) => isSongPlayable(s, playCfg))
    : rawList;
  return filtered.map((s) => mapSongToTrack(s)).filter(Boolean);
}

async function fetchTopListsSummary(signal) {
  const data = await api.cgiCall(
    "music.musicToplist.Toplist",
    "GetAll",
    {},
    { platform: "android", signal },
  );
  const groups = Array.isArray(data?.group) ? data.group : [];
  const all = groups.flatMap((g) => (Array.isArray(g?.toplist) ? g.toplist : []));
  const preferredIds = [26, 62, 427, 4, 135, 27, 3, 16, 17];
  const byId = new Map(all.map((t) => [Number(t.topId), t]));
  const picked = [];
  for (const id of preferredIds) {
    if (byId.has(id)) picked.push(byId.get(id));
  }
  for (const item of all) {
    if (picked.length >= 12) break;
    if (!picked.includes(item)) picked.push(item);
  }
  return picked.slice(0, 12).map((item) => ({
    id: `${TOP_ID_PREFIX}${item.topId}`,
    title: String(item.title || `榜单 ${item.topId}`),
    creator: "QQ 音乐巅峰榜",
    artworkUrl: normalizeQQCoverUrl(item.frontPicUrl || item.headPicUrl || null),
    trackCount:
      Number.isInteger(Number(item.totalNum)) && Number(item.totalNum) > 0
        ? Number(item.totalNum)
        : null,
    description: typeof item.intro === "string" ? item.intro.slice(0, 300) : null,
  }));
}

async function fetchLikedSongIdSet(profile, { forceRefresh = false } = {}) {
  if (!profile?.userId) return new Set();
  const now = Date.now();
  if (
    !forceRefresh &&
    likedSongIdCache.userId === profile.userId &&
    now - likedSongIdCache.fetchedAt < 2 * 60 * 1000
  ) {
    return likedSongIdCache.ids;
  }

  const ids = new Set();
  try {
    const param = {
      disstid: profile.myFavDissId ? Number(profile.myFavDissId) : 0,
      dirid: 201,
      tag: 0,
      song_begin: 0,
      song_num: 500,
      userinfo: 0,
      orderlist: 1,
      onlysonglist: 1,
      ...(profile.encryptUin ? { enc_host_uin: profile.encryptUin } : {}),
    };
    const data = await api.cgiCall(
      "music.srfDissInfo.DissInfo",
      "CgiGetDiss",
      param,
      { platform: "android" },
    );
    const songs = Array.isArray(data?.songlist) ? data.songlist : [];
    for (const s of songs) {
      if (s?.id) ids.add(String(s.id));
    }
  } catch {}

  likedSongIdCache = { userId: profile.userId, ids, fetchedAt: now };
  return ids;
}

function formatCommentCount(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return "0 赞";
  if (num >= 10000) return `${(num / 10000).toFixed(1)}w 赞`;
  return `${num} 赞`;
}

function formatCommentTime(secOrMs) {
  const raw = Number(secOrMs || 0);
  if (!Number.isFinite(raw) || raw <= 0) return "";
  const ms = raw > 1e12 ? raw : raw * 1000;
  try {
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  } catch {
    return "";
  }
}

async function resolveQQSongMetaForTrack(track) {
  if (!track) return null;
  const parsed = typeof track.uri === "string" ? parseTrackUri(track.uri) : null;
  if (parsed && parsed.pluginId === ctx?.pluginId) {
    const raw = await fetchTrackMetaByIdOrMid(parsed.trackId);
    if (raw) {
      const mapped = mapSongToTrack(raw);
      return {
        songId: Number(mapped?.extra?.songId || raw.id || 0),
        songMid: mapped?.extra?.songMid || raw.mid || parsed.trackId,
        songType: Number(mapped?.extra?.songType || raw.type || 0),
      };
    }
  }
  const matched = await findBestQQTrack(track);
  if (!matched) return null;
  return {
    songId: Number(matched.extra?.songId || 0),
    songMid: matched.extra?.songMid || matched.id,
    songType: Number(matched.extra?.songType || 0),
  };
}

async function publishDrawerSection(playlists = cachedDrawerPlaylists) {
  if (!ctx?.ui?.setDrawerSections) return;
  const cfg = (await ctx.config.getAll()) || {};
  if (cfg.showPlaylistsInDrawer === false) {
    await ctx.ui.setDrawerSections([]).catch(() => {});
    return;
  }

  const items = [
    {
      id: DRAWER_RADAR_ID,
      title: "雷达推荐",
      subtitle: "QQ 音乐每日个性化雷达歌曲",
      badge: "雷达",
      active: activeDrawerItemId === DRAWER_RADAR_ID,
    },
    {
      id: DRAWER_RADIO_ID,
      title: "猜你喜欢电台",
      subtitle: "QQ 音乐无限电台（播至末尾自动续播）",
      badge: "FM",
      active: activeDrawerItemId === DRAWER_RADIO_ID,
    },
    ...(Array.isArray(playlists) ? playlists : []).slice(0, 40).map((pl) => ({
      id: pl.id,
      title: pl.title,
      subtitle: pl.creator ? `创建者：${pl.creator}` : undefined,
      badge: Number.isInteger(pl.trackCount) ? String(pl.trackCount) : undefined,
      active: activeDrawerItemId === pl.id,
    })),
  ];

  await ctx.ui
    .setDrawerSections([
      {
        id: DRAWER_SECTION_ID,
        title: "QQ 音乐歌单",
        collapsible: true,
        items,
      },
    ])
    .catch(() => {});
}

async function syncUserPlaylistsToDrawer({ notifyOnError = false } = {}) {
  if (!ctx || !api) return;
  const cfg = (await ctx.config.getAll()) || {};
  if (cfg.showPlaylistsInDrawer === false) {
    cachedDrawerPlaylists = [];
    await ctx.ui.setDrawerSections([]).catch(() => {});
    return;
  }
  try {
    if (!(await api.hasSession())) {
      cachedDrawerPlaylists = [];
      await publishDrawerSection([]);
      return;
    }
    cachedDrawerPlaylists = await fetchUserPlaylistsInternal();
    await publishDrawerSection(cachedDrawerPlaylists);
  } catch (err) {
    await publishDrawerSection([]);
    if (notifyOnError) {
      await ctx.ui
        .toast(`同步 QQ 音乐歌单失败：${err?.message || err}`)
        .catch(() => {});
    }
  }
}

async function registerStaticUiExtensions() {
  if (!ctx?.ui) return;
  await Promise.allSettled([
    ctx.ui.setContextMenuItems([
      { id: "qq-like", label: "红心收藏 / 取消喜欢（QQ 音乐）", when: "own-plugin" },
      { id: "qq-comments", label: "查看 QQ 音乐热评", when: "all" },
      { id: "qq-simi", label: "查找相似歌曲（QQ 音乐）", when: "all" },
    ]),
    ctx.ui.setCommands([
      {
        id: "play-radar",
        label: "播放雷达推荐",
        description: "获取 QQ 音乐今日雷达推荐歌曲并立即播放",
      },
      {
        id: "play-radio",
        label: "开启猜你喜欢电台",
        description: "启动 QQ 音乐猜你喜欢电台，播至末尾自动续播",
      },
      {
        id: "refresh-drawer",
        label: "刷新左侧歌单",
        description: "重新同步 QQ 音乐账号歌单到左侧抽屉",
      },
    ]),
  ]);
}

async function playRadarRecommendations() {
  const tracks = await fetchRadarTracks({ page: 1 });
  if (tracks.length === 0) {
    await ctx.ui.toast("暂未获取到可播放的雷达推荐歌曲");
    return;
  }
  activeDrawerItemId = DRAWER_RADAR_ID;
  await ctx.queue.playTracks(tracks, {
    startIndex: 0,
    queueId: "qq-radar",
    queueTitle: "QQ 音乐雷达推荐",
  });
  await publishDrawerSection();
  await ctx.ui.toast(`已开始播放 QQ 音乐雷达推荐（${tracks.length} 首）`);
}

async function playPersonalRadio() {
  const tracks = await fetchRadioTracks();
  if (tracks.length === 0) {
    await ctx.ui.toast("暂未获取到猜你喜欢推荐歌曲");
    return;
  }
  activeDrawerItemId = DRAWER_RADIO_ID;
  await ctx.queue.playTracks(tracks, {
    startIndex: 0,
    queueId: "qq-radio",
    queueTitle: "QQ 音乐猜你喜欢电台",
  });
  await publishDrawerSection();
  await ctx.ui.toast("已开启 QQ 音乐猜你喜欢电台");
}

async function showCommentsDetail(songId, track) {
  const [countRes, hotRes, newRes] = await Promise.allSettled([
    api.cgiCall(
      "music.globalComment.CommentCountSrv",
      "GetCmCount",
      { request: { biz_id: String(songId), biz_type: 1, biz_sub_type: 2 } },
      { platform: "android" },
    ),
    api.cgiCall(
      "music.globalComment.CommentRead",
      "GetHotCommentList",
      {
        BizType: 1,
        BizId: String(songId),
        LastCommentSeqNo: "",
        PageSize: 15,
        PageNum: 0,
        HotType: 1,
        WithAirborne: 0,
        PicEnable: 1,
      },
      { platform: "android" },
    ),
    api.cgiCall(
      "music.globalComment.CommentRead",
      "GetNewCommentList",
      {
        BizType: 1,
        BizId: String(songId),
        LastCommentSeqNo: "",
        PageSize: 15,
        PageNum: 0,
        HashTagID: "",
        PicEnable: 1,
        SelfSeeEnable: 1,
        AudioEnable: 1,
      },
      { platform: "android" },
    ),
  ]);

  const totalCount =
    countRes.status === "fulfilled"
      ? Number(countRes.value?.response?.count || 0)
      : 0;
  const totalView =
    countRes.status === "fulfilled"
      ? countRes.value?.response?.count_view || ""
      : "";
  const hot =
    hotRes.status === "fulfilled" &&
    Array.isArray(hotRes.value?.CommentList?.Comments)
      ? hotRes.value.CommentList.Comments
      : [];
  const latest =
    newRes.status === "fulfilled" &&
    Array.isArray(newRes.value?.CommentList?.Comments)
      ? newRes.value.CommentList.Comments
      : [];

  const mapComment = (c) => ({
    title: c?.Nick || "QQ 音乐用户",
    subtitle: formatCommentTime(c?.PubTime) || undefined,
    body: String(c?.Content || "").trim(),
    meta: formatCommentCount(c?.PraiseNum),
  });

  const blocks = [
    {
      type: "kv",
      items: [
        {
          key: "总评论数",
          value:
            totalView ||
            (totalCount > 0
              ? totalCount.toLocaleString()
              : String(hot.length + latest.length)),
        },
        { key: "精彩热评", value: `${hot.length} 条` },
      ],
    },
  ];
  if (hot.length > 0) {
    blocks.push({
      type: "list",
      heading: "精彩热评",
      items: hot.slice(0, 15).map(mapComment),
    });
  }
  if (latest.length > 0) {
    blocks.push({
      type: "list",
      heading: hot.length > 0 ? "最新评论" : "热门评论",
      items: latest.slice(0, 15).map(mapComment),
    });
  }
  if (hot.length === 0 && latest.length === 0) {
    blocks.push({ type: "text", text: "这首歌暂时还没有评论。" });
  }

  lastDetailContext = { kind: "comments", songId, track };
  await ctx.ui.showDetail({
    title: `QQ 音乐热评 · ${track.title}`,
    subtitle: track.artist || undefined,
    blocks,
    actions: [{ id: "refresh-comments", label: "刷新评论", primary: true }],
  });
}

async function showSimilarSongsDetail(songId, track) {
  const [data, playCfg] = await Promise.all([
    api.cgiCall(
      "music.recommend.TrackRelationServer",
      "GetSimilarSongs",
      { songid: Number(songId) },
      { platform: "android" },
    ),
    getPlayabilityConfig(),
  ]);
  const rawSongs = (Array.isArray(data?.vecSong) ? data.vecSong : [])
    .map((item) => item?.track || item)
    .filter(Boolean);
  for (const s of rawSongs) cacheTrackRaw(s);
  const filtered = playCfg.filterUnplayable
    ? rawSongs.filter((s) => isSongPlayable(s, playCfg))
    : rawSongs;
  const tracks = filtered.map((s) => mapSongToTrack(s)).filter(Boolean);

  lastDetailContext = { kind: "simi", songId, track, tracks };
  await ctx.ui.showDetail({
    title: `相似歌曲 · ${track.title}`,
    subtitle:
      tracks.length > 0
        ? `点击任意曲目可立即插播（共 ${tracks.length} 首）`
        : track.artist || undefined,
    blocks:
      tracks.length > 0
        ? [{ type: "tracks", heading: "QQ 音乐相似推荐", tracks }]
        : [{ type: "text", text: "暂未找到相似歌曲推荐。" }],
    actions:
      tracks.length > 0
        ? [{ id: "append-simi-tracks", label: "全部加入播放队列", primary: true }]
        : undefined,
  });
}

async function toggleQQMusicLike(meta, track) {
  const profile = await api.fetchAccountProfile({ forceRefresh: false });
  if (!profile) {
    throw new PluginError("AUTH_REQUIRED", "请先在设置中登录 QQ 音乐账号");
  }
  if (!meta?.songId) {
    throw new PluginError("NOT_FOUND", "未能获取该曲目的数字 ID");
  }

  const likedSet = await fetchLikedSongIdSet(profile);
  const idKey = String(meta.songId);
  const nextLike = !likedSet.has(idKey);
  const method = nextLike ? "AddSonglist" : "DelSonglist";

  const data = await api.cgiCall(
    "music.musicasset.PlaylistDetailWrite",
    method,
    {
      dirId: 201,
      tid: profile.myFavDissId ? Number(profile.myFavDissId) : 0,
      bFmtUtf8: true,
      v_songInfo: [
        {
          songId: Number(meta.songId),
          songType: toSonglistWriteType(meta.songType),
        },
      ],
    },
    { platform: "android", requireLogin: true },
  );

  if (Number(data?.retCode ?? 0) !== 0) {
    throw new PluginError("NETWORK_ERROR", "更新 QQ 音乐「我喜欢」状态失败");
  }
  if (nextLike) likedSet.add(idKey);
  else likedSet.delete(idKey);

  await ctx.ui.toast(
    nextLike
      ? `已将「${track.title}」红心收藏到 QQ 音乐`
      : `已将「${track.title}」从 QQ 音乐「我喜欢」移除`,
  );
}

// ── 微信扫码登录状态机（零重定向，长轮询单飞解耦，彻底规避 8s RPC 超时） ──

function notifyQrWaiters(session) {
  const waiters = session.waiters.splice(0, session.waiters.length);
  for (const fn of waiters) fn();
}

function cleanupExpiredQrSessions() {
  const now = Date.now();
  for (const [k, s] of qrSessions.entries()) {
    if (now - s.createdAt > WX_QR_EXPIRE_MS + 30000) {
      s.aborted = true;
      s.ac?.abort();
      qrSessions.delete(k);
    }
  }
}

async function pumpWxLongPoll(session) {
  if (session.polling || session.terminal || session.aborted) return;
  session.polling = true;

  try {
    while (!session.terminal && !session.aborted) {
      if (Date.now() - session.createdAt > WX_QR_EXPIRE_MS) {
        session.status = "expired";
        session.message = "二维码已过期，请刷新后重试";
        session.terminal = true;
        notifyQrWaiters(session);
        break;
      }

      const ac = new AbortController();
      session.ac = ac;
      const lastParam = session.lastCode ? `&last=${session.lastCode}` : "";
      const pollUrl = `https://lp.open.weixin.qq.com/connect/l/qrconnect?uuid=${encodeURIComponent(session.uuid)}${lastParam}&_=${Date.now()}`;

      let text = "";
      try {
        const res = await api.httpGet(pollUrl, {
          headers: { Referer: "https://open.weixin.qq.com/" },
          timeoutMs: 25000,
          signal: ac.signal,
        });
        text = await res.text();
      } catch (err) {
        if (session.aborted) break;
        if (err?.code === "TIMEOUT") {
          continue;
        }
        // 短暂网络波动等待 1s 后继续轮询
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }

      const m = /window\.wx_errcode=(\d+);window\.wx_code='([^']*)'/.exec(text);
      if (!m) continue;
      const errcode = Number(m[1]);
      const wxCode = m[2] || "";

      if (errcode === 408) {
        // 等待扫码
        continue;
      }
      if (errcode === 404) {
        session.status = "scanned";
        session.lastCode = 404;
        session.message = "微信已扫码，请在手机上点击确认登录";
        notifyQrWaiters(session);
        continue;
      }
      if (errcode === 402) {
        session.status = "expired";
        session.message = "二维码已过期，请点击刷新重试";
        session.terminal = true;
        notifyQrWaiters(session);
        break;
      }
      if (errcode === 403) {
        session.status = "expired";
        session.message = "已在微信端取消登录，请重新扫码";
        session.terminal = true;
        notifyQrWaiters(session);
        break;
      }
      if (errcode === 405 && wxCode) {
        try {
          const loginData = await api.cgiCall(
            "music.login.LoginServer",
            "Login",
            { code: wxCode, strAppid: "wx48db31d50e334801" },
            { platform: "android", commOverride: { tmeLoginType: 1 } },
          );
          const cred = normalizeCredentialFromLogin(loginData);
          if (!cred) {
            throw new PluginError("AUTH_REQUIRED", "换取 QQ 音乐登录凭据失败");
          }
          await api.saveCredential(cred);
          const profile = await api.fetchAccountProfile({ forceRefresh: true });
          ctx.logger.info("QQ 音乐微信扫码登录成功", {
            user: profile?.nickname || cred.str_musicid,
          });
          likedSongIdCache = { userId: null, ids: new Set(), fetchedAt: 0 };
          syncUserPlaylistsToDrawer().catch(() => {});
          session.status = "confirmed";
          session.account = {
            loggedIn: true,
            displayName: profile?.nickname || `QQ音乐用户 ${cred.str_musicid.slice(-4)}`,
            avatarUrl: profile?.avatarUrl || undefined,
            badge: profile?.badge,
          };
          session.terminal = true;
          notifyQrWaiters(session);
        } catch (err) {
          session.status = "expired";
          session.message = err?.message || "微信登录校验失败，请重试";
          session.terminal = true;
          notifyQrWaiters(session);
        }
        break;
      }
    }
  } finally {
    session.polling = false;
    session.ac = null;
  }
}

const pluginDefinition = definePlugin({
  async activate(pluginCtx) {
    ctx = pluginCtx;
    api = createQQMusicClient(ctx);
    await registerStaticUiExtensions();
    unsubscribeConfig = ctx.config.onChange(() => {
      syncUserPlaylistsToDrawer().catch(() => {});
    });
    // 异步非阻塞拉取左侧歌单与刷新临期凭证，绝不阻塞插件启动握手
    api.refreshCredential({ force: false }).catch(() => {});
    syncUserPlaylistsToDrawer().catch(() => {});
    ctx.logger.info("QQ 音乐插件已启动");
  },

  async deactivate() {
    if (unsubscribeConfig) {
      unsubscribeConfig();
      unsubscribeConfig = null;
    }
    for (const s of qrSessions.values()) {
      s.aborted = true;
      s.ac?.abort();
    }
    qrSessions.clear();
    if (ctx) ctx.logger.info("QQ 音乐插件已停止");
    trackMetaCache.clear();
    cachedDrawerPlaylists = [];
    activeDrawerItemId = null;
    likedSongIdCache = { userId: null, ids: new Set(), fetchedAt: 0 };
    lastDetailContext = null;
    skipGuard = { count: 0, windowStart: 0, lastUri: "" };
    radioRefillInFlight = false;
    ctx = null;
    api = null;
  },

  source: {
    async searchTracks(query, { page = 1, pageSize = 30, signal } = {}) {
      const q = String(query || "").trim();
      if (!q) return { items: [], hasMore: false, total: 0 };
      const [{ body, meta, limit, pageNum }, playCfg] = await Promise.all([
        searchDesktop(q, 0, { page, pageSize, signal }),
        getPlayabilityConfig(),
      ]);
      const rawSongs = Array.isArray(body?.song?.list) ? body.song.list : [];
      for (const s of rawSongs) cacheTrackRaw(s);
      const total = Number(meta?.sum || rawSongs.length);
      const filtered = playCfg.filterUnplayable
        ? rawSongs.filter((s) => isSongPlayable(s, playCfg))
        : rawSongs;
      const items = filtered.map((s) => mapSongToTrack(s)).filter(Boolean);
      const nextPage = Number(meta?.nextpage ?? -1);
      return {
        items,
        hasMore:
          (nextPage !== -1 && pageNum * limit < total) && rawSongs.length > 0,
        total,
      };
    },

    async searchAlbums(query, { page = 1, pageSize = 24, signal } = {}) {
      const q = String(query || "").trim();
      if (!q) return { items: [], hasMore: false, total: 0 };
      const { body, meta, limit, pageNum } = await searchDesktop(q, 2, {
        page,
        pageSize,
        signal,
      });
      const rawAlbums = Array.isArray(body?.album?.list) ? body.album.list : [];
      const total = Number(meta?.sum || rawAlbums.length);
      const items = rawAlbums.map(mapAlbum).filter(Boolean);
      const nextPage = Number(meta?.nextpage ?? -1);
      return {
        items,
        hasMore:
          (nextPage !== -1 && pageNum * limit < total) && items.length > 0,
        total,
      };
    },

    async searchPlaylists(query, { page = 1, pageSize = 24, signal } = {}) {
      const q = String(query || "").trim();
      if (!q) return { items: [], hasMore: false, total: 0 };
      const { body, meta, limit, pageNum } = await searchDesktop(q, 3, {
        page,
        pageSize,
        signal,
      });
      const rawPlaylists = Array.isArray(body?.songlist?.list)
        ? body.songlist.list
        : [];
      const total = Number(meta?.sum || rawPlaylists.length);
      const items = rawPlaylists.map(mapPlaylist).filter(Boolean);
      const nextPage = Number(meta?.nextpage ?? -1);
      return {
        items,
        hasMore:
          (nextPage !== -1 && pageNum * limit < total) && items.length > 0,
        total,
      };
    },

    async getAlbumTracks(albumId, { signal } = {}) {
      const id = String(albumId || "").trim();
      if (!id) throw new PluginError("NOT_FOUND", "无效的专辑 ID");
      const isNum = /^\d+$/.test(id);

      const [detailData, songsData, playCfg] = await Promise.all([
        api
          .cgiCall(
            "music.musichallAlbum.AlbumInfoServer",
            "GetAlbumDetail",
            isNum ? { albumId: Number(id) } : { albumMId: id },
            { platform: "desktop", signal },
          )
          .catch(() => null),
        api.cgiCall(
          "music.musichallAlbum.AlbumSongList",
          "GetAlbumSongList",
          {
            ...(isNum ? { albumId: Number(id) } : { albumMid: id }),
            begin: 0,
            num: 200,
            order: 2,
          },
          { platform: "desktop", signal },
        ),
        getPlayabilityConfig(),
      ]);

      const basic = detailData?.basicInfo || {};
      const singers = Array.isArray(detailData?.singer?.singerList)
        ? detailData.singer.singerList
        : [];
      const albumPmid = basic.pmid || basic.albumMid || (isNum ? "" : id);
      const albumCover = buildAlbumCoverUrl(albumPmid, 800);
      const album = {
        id: basic.albumMid || id,
        title: basic.albumName || id,
        artist:
          singers
            .map((s) => s?.name)
            .filter(Boolean)
            .join(" / ") || "未知歌手",
        year: /^\d{4}/.test(String(basic.publishDate || ""))
          ? Number(String(basic.publishDate).slice(0, 4))
          : null,
        artworkUrl: albumCover,
        trackCount:
          Number.isInteger(Number(songsData?.totalNum))
            ? Number(songsData.totalNum)
            : null,
        description:
          typeof basic.desc === "string" && basic.desc.trim()
            ? basic.desc.trim().slice(0, 300)
            : null,
      };

      const rawList = (Array.isArray(songsData?.songList) ? songsData.songList : [])
        .map((item) => item?.songInfo || item)
        .filter(Boolean);
      for (const s of rawList) cacheTrackRaw(s);
      const filtered = playCfg.filterUnplayable
        ? rawList.filter((s) => isSongPlayable(s, playCfg))
        : rawList;
      const tracks = filtered
        .map((s) => mapSongToTrack(s, albumCover))
        .filter(Boolean);

      return { album, tracks };
    },

    async getPlaylistTracks(
      playlistId,
      { page = 1, pageSize = 200, signal } = {},
    ) {
      const id = String(playlistId || "").trim();
      if (!id) throw new PluginError("NOT_FOUND", "无效的歌单 ID");
      const limit = Math.min(200, Math.max(1, Number(pageSize) || 200));
      const pageNum = Math.max(1, Number(page) || 1);
      const offset = (pageNum - 1) * limit;
      const playCfg = await getPlayabilityConfig();

      // 巅峰榜单虚拟歌单（id 形如 `top-26`）
      if (id.startsWith(TOP_ID_PREFIX)) {
        const topId = Number(id.slice(TOP_ID_PREFIX.length));
        if (!Number.isInteger(topId) || topId <= 0) {
          throw new PluginError("NOT_FOUND", "无效的榜单 ID");
        }
        const data = await api.cgiCall(
          "music.musicToplist.Toplist",
          "GetDetail",
          { topId, offset, num: limit, withTags: true },
          { platform: "android", signal },
        );
        const info = data?.data || {};
        const rawSongs = Array.isArray(data?.songInfoList)
          ? data.songInfoList
          : [];
        for (const s of rawSongs) cacheTrackRaw(s);
        const total = Number(info.totalNum || rawSongs.length);
        const filtered = playCfg.filterUnplayable
          ? rawSongs.filter((s) => isSongPlayable(s, playCfg))
          : rawSongs;
        const items = filtered.map((s) => mapSongToTrack(s)).filter(Boolean);
        return {
          playlist: {
            id,
            title: info.title || `榜单 ${topId}`,
            creator: "QQ 音乐巅峰榜",
            artworkUrl: normalizeQQCoverUrl(
              info.frontPicUrl || info.headPicUrl || null,
            ),
            trackCount: total,
            description:
              typeof info.intro === "string" ? info.intro.slice(0, 300) : null,
          },
          tracks: {
            items,
            hasMore: offset + rawSongs.length < total && rawSongs.length > 0,
            total,
          },
        };
      }

      // 「我喜欢」红心歌单（dirid=201）
      let param;
      if (id === MY_FAV_PLAYLIST_ID) {
        const profile = await api.fetchAccountProfile({ signal });
        if (!profile) {
          throw new PluginError("AUTH_REQUIRED", "请先登录 QQ 音乐账号");
        }
        param = {
          disstid: profile.myFavDissId ? Number(profile.myFavDissId) : 0,
          dirid: 201,
          tag: 1,
          song_begin: offset,
          song_num: limit,
          userinfo: 1,
          orderlist: 1,
          onlysonglist: 0,
          ...(profile.encryptUin ? { enc_host_uin: profile.encryptUin } : {}),
        };
      } else {
        if (!/^\d+$/.test(id)) {
          throw new PluginError("NOT_FOUND", "无效的歌单 ID");
        }
        param = {
          disstid: Number(id),
          dirid: 0,
          tag: 1,
          song_begin: offset,
          song_num: limit,
          userinfo: 1,
          orderlist: 1,
          onlysonglist: 0,
        };
      }

      const data = await api.cgiCall(
        "music.srfDissInfo.DissInfo",
        "CgiGetDiss",
        param,
        { platform: "android", signal },
      );
      const dirinfo = data?.dirinfo || {};
      const rawSongs = Array.isArray(data?.songlist) ? data.songlist : [];
      for (const s of rawSongs) cacheTrackRaw(s);
      const total = Number(
        data?.total_song_num ?? dirinfo.songnum ?? rawSongs.length,
      );
      const filtered = playCfg.filterUnplayable
        ? rawSongs.filter((s) => isSongPlayable(s, playCfg))
        : rawSongs;
      const items = filtered.map((s) => mapSongToTrack(s)).filter(Boolean);

      const playlist = {
        id,
        title: dirinfo.title || (id === MY_FAV_PLAYLIST_ID ? "我喜欢" : id),
        creator: dirinfo.creator?.nick || null,
        artworkUrl: normalizeQQCoverUrl(dirinfo.picurl || null),
        trackCount: total,
        description:
          typeof dirinfo.desc === "string" && dirinfo.desc.trim()
            ? dirinfo.desc.trim().slice(0, 300)
            : null,
      };

      return {
        playlist,
        tracks: {
          items,
          hasMore: offset + rawSongs.length < total && rawSongs.length > 0,
          total,
        },
      };
    },

    async getHomeSections({ signal } = {}) {
      const sections = [];
      const [profile, playCfg] = await Promise.all([
        api.fetchAccountProfile({ signal }).catch(() => null),
        getPlayabilityConfig(),
      ]);

      if (profile) {
        const [radarRes, userPlRes, recPlRes, topRes, newAlbumRes] =
          await Promise.allSettled([
            fetchRadarTracks({ page: 1, signal }),
            fetchUserPlaylistsInternal(signal),
            api.cgiCall(
              "music.playlist.PlaylistSquare",
              "GetRecommendFeed",
              { From: 0, Size: 12 },
              { platform: "android", signal },
            ),
            fetchTopListsSummary(signal),
            api.cgiCall(
              "newalbum.NewAlbumServer",
              "get_new_album_info",
              { area: 1, start: 0, num: 18 },
              { platform: "android", signal },
            ),
          ]);

        if (radarRes.status === "fulfilled" && radarRes.value.length > 0) {
          sections.push({
            id: "radar-songs",
            title: "每日雷达推荐",
            kind: "tracks",
            items: radarRes.value.slice(0, 20),
          });
        }
        if (userPlRes.status === "fulfilled" && userPlRes.value.length > 0) {
          sections.push({
            id: "my-playlists",
            title: "我的歌单",
            kind: "playlists",
            items: userPlRes.value.slice(0, 12),
          });
        }
        if (recPlRes.status === "fulfilled") {
          const recs = (Array.isArray(recPlRes.value?.List) ? recPlRes.value.List : [])
            .map((entry) => mapPlaylist(entry?.Playlist?.basic))
            .filter(Boolean);
          if (recs.length > 0) {
            sections.push({
              id: "recommend-playlists",
              title: "为你推荐歌单",
              kind: "playlists",
              items: recs,
            });
          }
        }
        if (topRes.status === "fulfilled" && topRes.value.length > 0) {
          sections.push({
            id: "top-lists",
            title: "巅峰榜单",
            kind: "playlists",
            items: topRes.value.slice(0, 8),
          });
        }
        if (newAlbumRes.status === "fulfilled") {
          const albums = (Array.isArray(newAlbumRes.value?.albums)
            ? newAlbumRes.value.albums
            : []
          )
            .map(mapAlbum)
            .filter(Boolean);
          if (albums.length > 0) {
            sections.push({
              id: "new-albums",
              title: "新碟上架",
              kind: "albums",
              items: albums,
            });
          }
        }
      } else {
        // 访客模式：推荐歌单 + 巅峰榜单 + 新碟上架 + 新歌速递
        const [recPlRes, topRes, newAlbumRes, newSongRes] =
          await Promise.allSettled([
            api.cgiCall(
              "music.playlist.PlaylistSquare",
              "GetRecommendFeed",
              { From: 0, Size: 12 },
              { platform: "android", signal },
            ),
            fetchTopListsSummary(signal),
            api.cgiCall(
              "newalbum.NewAlbumServer",
              "get_new_album_info",
              { area: 1, start: 0, num: 18 },
              { platform: "android", signal },
            ),
            api.cgiCall(
              "newsong.NewSongServer",
              "get_new_song_info",
              { type: 5 },
              { platform: "android", signal },
            ),
          ]);

        if (recPlRes.status === "fulfilled") {
          const pls = (Array.isArray(recPlRes.value?.List) ? recPlRes.value.List : [])
            .map((entry) => mapPlaylist(entry?.Playlist?.basic))
            .filter(Boolean);
          if (pls.length > 0) {
            sections.push({
              id: "hot-playlists",
              title: "热门推荐歌单",
              kind: "playlists",
              items: pls,
            });
          }
        }
        if (topRes.status === "fulfilled" && topRes.value.length > 0) {
          sections.push({
            id: "top-lists",
            title: "巅峰榜单",
            kind: "playlists",
            items: topRes.value.slice(0, 8),
          });
        }
        if (newAlbumRes.status === "fulfilled") {
          const albums = (Array.isArray(newAlbumRes.value?.albums)
            ? newAlbumRes.value.albums
            : []
          )
            .map(mapAlbum)
            .filter(Boolean);
          if (albums.length > 0) {
            sections.push({
              id: "new-albums",
              title: "新碟上架",
              kind: "albums",
              items: albums,
            });
          }
        }
        if (newSongRes.status === "fulfilled") {
          const rawSongs = Array.isArray(newSongRes.value?.songlist)
            ? newSongRes.value.songlist
            : [];
          for (const s of rawSongs) cacheTrackRaw(s);
          const filtered = playCfg.filterUnplayable
            ? rawSongs.filter((s) => isSongPlayable(s, playCfg))
            : rawSongs;
          const songs = filtered
            .slice(0, 20)
            .map((s) => mapSongToTrack(s))
            .filter(Boolean);
          if (songs.length > 0) {
            sections.push({
              id: "new-songs",
              title: "新歌速递",
              kind: "tracks",
              items: songs,
            });
          }
        }
      }

      return sections;
    },

    async getUserPlaylists({ signal } = {}) {
      return fetchUserPlaylistsInternal(signal);
    },

    async getUserAlbums({ signal } = {}) {
      const seen = new Set();
      const out = [];
      const appendUnique = (list) => {
        for (const item of list) {
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          out.push(item);
        }
      };

      const profile = await api
        .fetchAccountProfile({ signal })
        .catch(() => null);
      const tasks = [
        api.cgiCall(
          "newalbum.NewAlbumServer",
          "get_new_album_info",
          { area: 1, start: 0, num: 24 },
          { platform: "android", signal },
        ),
      ];
      if (profile?.encryptUin) {
        tasks.unshift(
          api.cgiCall(
            "music.musicasset.AlbumFavRead",
            "CgiGetAlbumFavInfo",
            { euin: profile.encryptUin, offset: 0, size: 100 },
            { platform: "android", signal },
          ),
        );
      }

      const settled = await Promise.allSettled(tasks);
      if (profile?.encryptUin) {
        const favRes = settled[0];
        if (favRes?.status === "fulfilled") {
          const favAlbums = (Array.isArray(favRes.value?.v_list)
            ? favRes.value.v_list
            : []
          )
            .map(mapAlbum)
            .filter(Boolean);
          appendUnique(favAlbums);
        }
      }

      const newRes = settled[profile?.encryptUin ? 1 : 0];
      if (newRes?.status === "fulfilled") {
        const newAlbums = (Array.isArray(newRes.value?.albums)
          ? newRes.value.albums
          : []
        )
          .map(mapAlbum)
          .filter(Boolean);
        appendUnique(newAlbums);
      }
      return out;
    },

    async resolveStream(track, opts = {}) {
      return resolveStreamForTrack(track, opts);
    },

    async resolveFallbackStream(
      track,
      { errorCode, quality, signal } = {},
    ) {
      const cfg = (await ctx.config.getAll()) || {};
      if (cfg.enableStreamFallback !== true) return null;
      if (!["VIP_REQUIRED", "GEO_BLOCKED", "NOT_FOUND"].includes(errorCode)) {
        return null;
      }
      const profile = await api
        .fetchAccountProfile({ forceRefresh: false })
        .catch(() => null);
      const candidates = await findCandidateQQTracks(track, signal, {
        preferPlayable: !profile?.vip,
      }).catch(() => []);
      for (const candidate of candidates.slice(0, 3)) {
        try {
          return await resolveStreamForTrack(candidate, { quality, signal });
        } catch {}
      }
      return null;
    },

    async getCover(track, { signal } = {}) {
      let picUrl = normalizeQQCoverUrl(track?.artworkUrl || null);
      if (!picUrl && track?.id) {
        const raw = await fetchTrackMetaByIdOrMid(track.id, signal).catch(
          () => null,
        );
        const mapped = raw ? mapSongToTrack(raw) : null;
        picUrl = normalizeQQCoverUrl(mapped?.artworkUrl || null);
      }
      if (!picUrl && track?.title) {
        const matched = await findBestQQTrack(track, signal, {
          requireArtwork: true,
        }).catch(() => null);
        picUrl = normalizeQQCoverUrl(matched?.artworkUrl || null);
      }
      if (!picUrl) return null;
      return {
        url: picUrl,
        headers: { Referer: "https://y.qq.com/" },
      };
    },

    async matchCover(query, { signal } = {}) {
      const cfg = (await ctx.config.getAll()) || {};
      if (cfg.enableLocalCoverMatch === false) return null;
      const best = await findBestQQTrack(query, signal, {
        requireArtwork: true,
      });
      const picUrl = normalizeQQCoverUrl(best?.artworkUrl || null);
      if (!picUrl) return null;
      return {
        url: picUrl,
        headers: { Referer: "https://y.qq.com/" },
      };
    },
  },

  lyrics: {
    async getLyrics(track, { signal } = {}) {
      const idOrMid = String(track?.id || "").trim();
      if (!idOrMid) return null;
      let songId = Number(track?.extra?.songId || 0);
      let songMid = String(
        track?.extra?.songMid || (!/^\d+$/.test(idOrMid) ? idOrMid : ""),
      ).trim();
      let songType = Number(track?.extra?.songType || 1);

      if (!songId && songMid) {
        const raw = await fetchTrackMetaByIdOrMid(songMid, signal).catch(
          () => null,
        );
        if (raw?.id) songId = Number(raw.id);
      } else if (/^\d+$/.test(idOrMid) && !songId) {
        songId = Number(idOrMid);
      }

      if (!songId && !songMid) return null;
      return fetchLyricsForSong({ songId, songMid, songType }, signal);
    },

    async matchLyrics(query, { signal } = {}) {
      const cfg = (await ctx.config.getAll()) || {};
      if (cfg.enableLocalMatch !== true) return null;
      const best = await findBestQQTrack(query, signal);
      if (!best) return null;
      return fetchLyricsForSong(
        {
          songId: Number(best.extra?.songId || 0),
          songMid: best.extra?.songMid || best.id,
          songType: Number(best.extra?.songType || 1),
        },
        signal,
      );
    },
  },

  auth: {
    async getAccount() {
      const profile = await api.fetchAccountProfile({ forceRefresh: false });
      if (!profile) return { loggedIn: false };
      return {
        loggedIn: true,
        displayName: profile.nickname,
        avatarUrl: profile.avatarUrl || undefined,
        badge: profile.badge,
      };
    },

    async logout() {
      try {
        if (await api.hasSession()) {
          await api.cgiCall(
            "music.login.LoginServer",
            "Logout",
            {},
            { platform: "android", allowErrorCodes: [1000, 104400, 104401] },
          );
        }
      } catch {}
      await api.clearAuth();
      cachedDrawerPlaylists = [];
      activeDrawerItemId = null;
      likedSongIdCache = { userId: null, ids: new Set(), fetchedAt: 0 };
      await publishDrawerSection([]);
    },

    qr: {
      async start() {
        cleanupExpiredQrSessions();
        // 中止之前的微信长轮询会话，保持单活跃二维码
        for (const s of qrSessions.values()) {
          s.aborted = true;
          s.ac?.abort();
        }
        qrSessions.clear();

        const qs = new URLSearchParams({
          appid: "wx48db31d50e334801",
          redirect_uri:
            "https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=https://y.qq.com/",
          response_type: "code",
          scope: "snsapi_login",
          state: "STATE",
          href: "https://y.qq.com/mediastyle/music_v17/src/css/popup_wechat.css#wechat_redirect",
        });
        const pageRes = await api.httpGet(
          `https://open.weixin.qq.com/connect/qrconnect?${qs.toString()}`,
          { headers: { Referer: "https://y.qq.com/" }, timeoutMs: 10000 },
        );
        const html = await pageRes.text();
        const uuidMatch =
          /uuid=([a-zA-Z0-9_-]+)/.exec(html) ||
          /\/connect\/qrcode\/([a-zA-Z0-9_-]+)/.exec(html);
        const uuid = uuidMatch?.[1];
        if (!uuid) {
          throw new PluginError("NETWORK_ERROR", "获取微信登录二维码失败");
        }

        const imgRes = await api.httpGet(
          `https://open.weixin.qq.com/connect/qrcode/${encodeURIComponent(uuid)}`,
          {
            headers: {
              Referer: "https://open.weixin.qq.com/connect/qrconnect",
            },
            timeoutMs: 10000,
          },
        );
        const imgBuf = Buffer.from(await imgRes.arrayBuffer());
        if (imgBuf.byteLength === 0) {
          throw new PluginError("NETWORK_ERROR", "下载微信登录二维码图片失败");
        }
        const contentType =
          imgRes.headers["content-type"] || "image/jpeg";
        const qrDataUrl = `data:${contentType.split(";")[0]};base64,${imgBuf.toString("base64")}`;

        const session = {
          uuid,
          status: "pending",
          message: "请使用微信扫一扫登录 QQ 音乐（QQ 账号请用下方 Cookie 登录）",
          lastCode: null,
          account: undefined,
          terminal: false,
          aborted: false,
          polling: false,
          ac: null,
          waiters: [],
          createdAt: Date.now(),
        };
        qrSessions.set(uuid, session);
        // 后台启动单飞微信长轮询，不阻塞 start()
        pumpWxLongPoll(session).catch(() => {});

        return {
          key: uuid,
          qrDataUrl,
          expiresInSec: 180,
          tip: "请使用微信扫一扫登录 QQ 音乐（QQ 账号请使用下方 Cookie 登录）",
        };
      },

      async poll(key) {
        const session = qrSessions.get(key);
        if (!session) {
          return { status: "expired", message: "二维码会话已失效，请重新获取" };
        }
        if (!session.terminal && !session.polling) {
          pumpWxLongPoll(session).catch(() => {});
        }
        // 短暂等待状态跃迁（最多 800ms），扫码/确认瞬间即刻回显且远低于宿主 8s RPC 超时
        if (!session.terminal) {
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              const idx = session.waiters.indexOf(onChange);
              if (idx >= 0) session.waiters.splice(idx, 1);
              resolve();
            }, 800);
            const onChange = () => {
              clearTimeout(timer);
              resolve();
            };
            session.waiters.push(onChange);
          });
        }
        if (session.terminal) {
          qrSessions.delete(key);
        }
        return {
          status: session.status,
          message: session.message,
          ...(session.account ? { account: session.account } : {}),
        };
      },
    },

    form: {
      fields: [
        {
          key: "cookie",
          type: "password",
          label: "QQ 音乐 Cookie（支持 QQ / 微信账号）",
          placeholder: "粘贴 y.qq.com 完整 Cookie，或 uin=xxx; qm_keyst=xxx",
          required: true,
        },
      ],

      async submit(values) {
        const raw = String(values?.cookie || "").trim();
        if (!raw) {
          throw new PluginError("AUTH_REQUIRED", "请输入有效的 QQ 音乐 Cookie");
        }
        const cred = parseCredentialFromCookie(raw);
        if (!cred.str_musicid || !cred.musickey) {
          throw new PluginError(
            "AUTH_REQUIRED",
            "Cookie 中缺少 uin 或 qm_keyst / qqmusic_key 字段",
          );
        }
        await api.saveCredential(cred);
        const profile = await api.fetchAccountProfile({ forceRefresh: true });
        if (!profile) {
          await api.clearAuth();
          throw new PluginError(
            "AUTH_REQUIRED",
            "Cookie 无效或已过期，请从 y.qq.com 重新复制",
          );
        }
        ctx.logger.info("QQ 音乐 Cookie 登录成功", { user: profile.nickname });
        likedSongIdCache = { userId: null, ids: new Set(), fetchedAt: 0 };
        syncUserPlaylistsToDrawer().catch(() => {});
        return {
          loggedIn: true,
          displayName: profile.nickname,
          avatarUrl: profile.avatarUrl || undefined,
          badge: profile.badge,
        };
      },
    },
  },

  lifecycle: {
    async onTrackChange({ track }) {
      if (!ctx || !track) return;
      if (track.uri !== skipGuard.lastUri) {
        skipGuard.lastUri = "";
      }
      if (radioRefillInFlight) return;

      // 猜你喜欢电台播放到末尾时自动续播下一批推荐歌曲
      try {
        const q = await ctx.queue.get();
        const aq = q?.activeQueue;
        if (
          aq?.type === "online-playlist" &&
          aq.pluginId === ctx.pluginId &&
          aq.id === "qq-radio" &&
          q.tracks.length > 0 &&
          q.currentIndex >= q.tracks.length - 1
        ) {
          radioRefillInFlight = true;
          const existingUris = new Set(q.tracks.map((item) => item.uri));
          const nextBatch = (await fetchRadioTracks()).filter(
            (t) =>
              !existingUris.has(
                `dream-track://${ctx.pluginId}/${encodeURIComponent(t.id)}`,
              ),
          );
          if (nextBatch.length > 0) {
            await ctx.queue.append(nextBatch);
          }
        }
      } catch {} finally {
        radioRefillInFlight = false;
      }
    },

    async onTrackError({ track, error }) {
      if (!ctx || !track || track.pluginId !== ctx.pluginId) return;
      const cfg = (await ctx.config.getAll()) || {};
      if (cfg.autoSkipUnplayable !== true) return;
      const code = error?.code || "";
      if (!AUTO_SKIP_CODES.has(code)) return;

      const now = Date.now();
      if (now - skipGuard.windowStart > SKIP_WINDOW_MS) {
        skipGuard = { count: 0, windowStart: now, lastUri: "" };
      }
      if (skipGuard.lastUri === track.uri) return;
      if (skipGuard.count >= MAX_CONSECUTIVE_SKIPS) {
        await ctx.ui
          .toast("连续多首曲目无权限或无版权，已停止自动跳过")
          .catch(() => {});
        return;
      }

      const st = await ctx.player.getState().catch(() => null);
      if (!st || st.queueLength <= 1 || st.playMode === "one") return;
      if (st.track?.uri && st.track.uri !== track.uri) return;

      skipGuard.count += 1;
      skipGuard.lastUri = track.uri;
      await ctx.ui
        .toast(`「${track.title}」无权限或无版权，已自动切下一首`)
        .catch(() => {});
      await ctx.player.next().catch(() => {});
    },
  },

  ui: {
    async onDrawerItemClick({ sectionId, itemId }) {
      if (sectionId !== DRAWER_SECTION_ID) return;
      if (itemId === DRAWER_RADAR_ID) {
        await playRadarRecommendations();
        return;
      }
      if (itemId === DRAWER_RADIO_ID) {
        await playPersonalRadio();
        return;
      }
      const res = await pluginDefinition.source.getPlaylistTracks(itemId, {
        page: 1,
        pageSize: 200,
      });
      const tracks = res?.tracks?.items || [];
      if (tracks.length === 0) {
        await ctx.ui.toast("该歌单中暂无可播放曲目");
        return;
      }
      activeDrawerItemId = itemId;
      await ctx.queue.playTracks(tracks, {
        startIndex: 0,
        queueId: itemId,
        queueTitle: res.playlist?.title || itemId,
      });
      await publishDrawerSection();
    },

    async onContextMenuAction({ actionId, track }) {
      if (!track) return;
      const meta = await resolveQQSongMetaForTrack(track);
      if (!meta || !meta.songId) {
        await ctx.ui.toast("未能在 QQ 音乐匹配到该曲目");
        return;
      }
      if (actionId === "qq-like") {
        await toggleQQMusicLike(meta, track);
      } else if (actionId === "qq-comments") {
        await showCommentsDetail(meta.songId, track);
      } else if (actionId === "qq-simi") {
        await showSimilarSongsDetail(meta.songId, track);
      }
    },

    async onCommand({ commandId }) {
      if (commandId === "play-radar") {
        await playRadarRecommendations();
      } else if (commandId === "play-radio") {
        await playPersonalRadio();
      } else if (commandId === "refresh-drawer") {
        await syncUserPlaylistsToDrawer({ notifyOnError: true });
        await ctx.ui.toast(
          cachedDrawerPlaylists.length > 0
            ? `已同步 ${cachedDrawerPlaylists.length} 个 QQ 音乐歌单到左侧抽屉`
            : "已刷新左侧入口（登录 QQ 音乐后可同步个人歌单）",
        );
      }
    },

    async onDetailAction({ actionId }) {
      if (
        actionId === "refresh-comments" &&
        lastDetailContext?.kind === "comments"
      ) {
        await showCommentsDetail(
          lastDetailContext.songId,
          lastDetailContext.track,
        );
        return;
      }
      if (
        actionId === "append-simi-tracks" &&
        lastDetailContext?.kind === "simi" &&
        Array.isArray(lastDetailContext.tracks) &&
        lastDetailContext.tracks.length > 0
      ) {
        const added = await ctx.queue.append(lastDetailContext.tracks);
        await ctx.ui.toast(`已将 ${added} 首相似歌曲加入播放队列`);
      }
    },
  },
});

export default pluginDefinition;
