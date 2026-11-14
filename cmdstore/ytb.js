const axios = require("axios");
const fs = require("fs");
const path = require("path");

// New API: GET /YouTube?url=<youtube link>&format=<quality or audio format>
const DOWNLOAD_API = "http://187.127.141.81:7390/YouTube";
const VIDEO_QUALITY = "480"; // 4k, 1440, 1080, 720, 480, 320, 240, 144
const AUDIO_FORMAT = "mp3";  // mp3, m4a, webm, aac, flac, opus, ogg, wav

const YT_REGEX = /^(?:https?:\/\/)?(?:m\.|www\.)?(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=|shorts\/))((\w|-){11})(?:\S+)?$/;

const VIDEO_ACTIONS = ["-v", "video", "mp4"];
const AUDIO_ACTIONS = ["-a", "audio", "mp3", "music"];
const INFO_ACTIONS = ["-i", "info"];

// Only used for searching by keyword (the download API has no search endpoint)
const baseApiUrl = async () => {
  const base = await axios.get(
    "https://raw.githubusercontent.com/Mostakim0978/D1PT0/refs/heads/main/baseApiUrl.json"
  );
  return base.data.api;
};

module.exports = {
  config: {
    name: "ytb",
    version: "2.1.0",
    aliases: ["youtube"],
    author: "dipto",
    countDown: 5,
    role: 0,
    description: {
      en: "Download video, audio, and info from YouTube"
    },
    category: "media",
    guide: {
      en: "  {pn} [video|-v] [<video name>|<video link>]: download video from YouTube"
        + "\n   {pn} [audio|-a] [<video name>|<video link>]: download audio from YouTube"
        + "\n   {pn} [info|-i] [<video name>|<video link>]: view video information"
        + "\n   Example:"
        + "\n {pn} -v chipi chipi chapa chapa"
        + "\n {pn} -a chipi chipi chapa chapa"
        + "\n {pn} -i chipi chipi chapa chapa"
    }
  },

  onStart: async ({ api, args, event, commandName }) => {
    const action = (args[0] || "").toLowerCase();
    const isValid = [...VIDEO_ACTIONS, ...AUDIO_ACTIONS, ...INFO_ACTIONS].includes(action);
    const input = args.slice(1).join(" ").trim();

    if (!isValid || !input) {
      return api.sendMessage(
        "⚠️ Usage:\nytb -v <name|link>\nytb -a <name|link>\nytb -i <name|link>",
        event.threadID,
        event.messageID
      );
    }

    // ---------- Direct link ----------
    const match = input.match(YT_REGEX);
    if (match) {
      const videoID = match[1];
      if (INFO_ACTIONS.includes(action)) {
        return sendInfoFromApi(api, event, videoID);
      }
      return sendMedia(api, event, videoID, action);
    }

    // ---------- Keyword search ----------
    let result;
    try {
      const { data } = await axios.get(
        `${await baseApiUrl()}/ytFullSearch`,
        { params: { songName: input } }
      );
      result = data.slice(0, 6);
    } catch (err) {
      return api.sendMessage("❌ An error occurred: " + err.message, event.threadID, event.messageID);
    }

    if (!result.length) {
      return api.sendMessage("⭕ No search results match the keyword: " + input, event.threadID, event.messageID);
    }

    let msg = "";
    const thumbnails = [];
    result.forEach((info, i) => {
      thumbnails.push(streamFromUrl(info.thumbnail, "thumbnail.jpg").catch(() => null));
      msg += `${i + 1}. ${info.title}\nTime: ${info.time}\nChannel: ${info.channel.name}\n\n`;
    });

    const attachment = (await Promise.all(thumbnails)).filter(Boolean);

    api.sendMessage(
      {
        body: msg + "Reply to this message with a number to choose",
        attachment
      },
      event.threadID,
      (err, info) => {
        if (err) return console.error(err);
        global.GoatBot.onReply.set(info.messageID, {
          commandName,
          messageID: info.messageID,
          author: event.senderID,
          result,
          action
        });
      },
      event.messageID
    );
  },

  onReply: async ({ event, api, Reply }) => {
    if (event.senderID !== Reply.author) return;

    const { result, action } = Reply;
    const choice = parseInt(event.body);

    if (isNaN(choice) || choice <= 0 || choice > result.length) {
      return api.sendMessage("❌ Invalid choice. Please reply with a valid number.", event.threadID, event.messageID);
    }

    const selected = result[choice - 1];
    api.unsendMessage(Reply.messageID);

    if (INFO_ACTIONS.includes(action)) {
      try {
        await api.sendMessage(
          {
            body:
              `✨ | Title: ${selected.title}\n` +
              `⏳ | Duration: ${selected.time}\n` +
              `🌐 | Channel: ${selected.channel.name}\n` +
              `🔗 | Video Url: https://youtu.be/${selected.id}`,
            attachment: await streamFromUrl(selected.thumbnail, "info_thumb.jpg")
          },
          event.threadID,
          event.messageID
        );
      } catch (e) {
        console.error(e);
        return api.sendMessage("❌ Failed to retrieve video info. Please try again later.", event.threadID, event.messageID);
      }
      return;
    }

    return sendMedia(api, event, selected.id, action);
  }
};

// ---------- Helpers ----------

const MAX_SIZE = 24 * 1024 * 1024; // Messenger rejects larger uploads
const VIDEO_LADDER = ["1080", "720", "480", "320", "240", "144"];

// Qualities to try, best first, starting at VIDEO_QUALITY.
// If VIDEO_QUALITY isn't in the ladder (e.g. "360"), start at the nearest lower one.
// "mp4" is added last as a fallback in case the API wants a container name instead of a height.
function getVideoQualities() {
  const want = parseInt(VIDEO_QUALITY, 10);
  const start = VIDEO_LADDER.findIndex((q) => parseInt(q, 10) <= want);
  return [...VIDEO_LADDER.slice(start === -1 ? VIDEO_LADDER.length - 1 : start), "mp4"];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isMediaResponse(res, buf) {
  const type = String(res.headers["content-type"] || "").toLowerCase();
  return (
    res.status === 200 &&
    buf.length > 10000 &&
    !type.includes("json") &&
    !type.includes("html") &&
    !type.startsWith("text/")
  );
}

function titleFromHeaders(headers) {
  const cd = String(headers["content-disposition"] || "");
  const m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  if (!m) return "YouTube";
  try {
    return decodeURIComponent(m[1]).replace(/\.[a-z0-9]{2,4}$/i, "");
  } catch {
    return m[1];
  }
}

// Looks for a download link in a JSON reply, including one level of nesting
// (e.g. { data: {...} } or { result: { url: ... } })
const LINK_KEYS = [
  "downloadUrl", "download_url", "downloadLink", "download_link",
  "download", "dl", "result", "url", "link", "file", "video", "audio"
];

function findLink(obj) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of LINK_KEYS) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  for (const key of ["data", "result", "response"]) {
    if (obj[key] && typeof obj[key] === "object") {
      const found = findLink(obj[key]);
      if (found) return found;
    }
  }
  return null;
}

function findTitle(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (typeof obj.title === "string" && obj.title) return obj.title;
  for (const key of ["data", "result", "response"]) {
    if (obj[key] && typeof obj[key] === "object") {
      const found = findTitle(obj[key]);
      if (found) return found;
    }
  }
  return null;
}

// Polls a URL until real media bytes come back (handles "not ready" JSON/HTML pages)
async function fetchMedia(url) {
  for (let attempt = 1; attempt <= 20; attempt++) {
    const res = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 300000,
      maxContentLength: Infinity,
      validateStatus: () => true
    });
    const buf = Buffer.from(res.data);
    if (isMediaResponse(res, buf)) return { buf, headers: res.headers };
    console.log(`[ytb] file not ready (attempt ${attempt}): status=${res.status} type=${res.headers["content-type"]} size=${buf.length}`);
    await sleep(3000);
  }
  throw new Error("Download file was never ready");
}

// Calls the API. Handles both reply styles:
//  - the file itself is returned, or
//  - JSON containing a download link
async function getMedia(videoID, format) {
  const res = await axios.get(DOWNLOAD_API, {
    params: { url: `https://youtu.be/${videoID}`, format },
    responseType: "arraybuffer",
    timeout: 300000,
    maxContentLength: Infinity,
    validateStatus: () => true
  });
  const buf = Buffer.from(res.data);

  if (isMediaResponse(res, buf)) {
    return { title: titleFromHeaders(res.headers), buf, link: null };
  }

  let json;
  try {
    json = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new Error(`Unexpected API response (status ${res.status}): ${buf.toString("utf8").slice(0, 200)}`);
  }
  console.log("[ytb] API replied:", JSON.stringify(json).slice(0, 300));

  if (json.success === false || json.status === false || json.error) {
    throw new Error(
      (typeof json.error === "string" && json.error) || json.message || "API returned an error"
    );
  }

  const raw = findLink(json);
  if (!raw) throw new Error("No download link in API response: " + JSON.stringify(json).slice(0, 200));

  const link = new URL(raw, DOWNLOAD_API).href;
  const media = await fetchMedia(link);
  return { title: findTitle(json) || titleFromHeaders(media.headers), buf: media.buf, link };
}

async function sendMedia(api, event, videoID, action) {
  const isAudio = AUDIO_ACTIONS.includes(action);
  const ext = isAudio ? AUDIO_FORMAT : "mp4";

  const cacheDir = path.join(__dirname, "cache");
  if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
  const filePath = path.join(cacheDir, `ytb_${videoID}_${Date.now()}.${ext}`);

  const qualities = isAudio ? [AUDIO_FORMAT] : getVideoQualities();

  try {
    let media = null;
    let usedQuality = null;
    let lastError = null;

    for (const q of qualities) {
      try {
        const m = await getMedia(videoID, q);
        media = m;
        usedQuality = q;
        console.log(`[ytb] ${videoID} ${q}: ${(m.buf.length / 1048576).toFixed(1)} MB`);
        if (m.buf.length <= MAX_SIZE) break; // small enough, stop here
      } catch (err) {
        // This quality failed (unsupported format, API error...) -> try the next one
        lastError = err;
        console.log(`[ytb] ${videoID} ${q} failed: ${err.message}`);
      }
    }

    if (!media) throw lastError || new Error("All formats failed");

    // Still too big for Messenger -> send the link instead of failing the upload
    if (media.buf.length > MAX_SIZE) {
      return api.sendMessage(
        `⚠️ File is too large to upload (${(media.buf.length / 1048576).toFixed(1)} MB).\n• Title: ${media.title}` +
          (media.link ? `\n🔗 ${media.link}` : ""),
        event.threadID,
        event.messageID
      );
    }

    fs.writeFileSync(filePath, media.buf);

    const formatLabel = isAudio
      ? AUDIO_FORMAT
      : /^\d+$/.test(usedQuality) ? `${usedQuality}p` : usedQuality;

    await api.sendMessage(
      {
        body: `• Title: ${media.title}\n• Format: ${formatLabel}`,
        attachment: fs.createReadStream(filePath)
      },
      event.threadID,
      () => fs.existsSync(filePath) && fs.unlinkSync(filePath),
      event.messageID
    );
  } catch (e) {
    console.error(e);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return api.sendMessage(
      "❌ Failed to download the video/audio. Please try again later.",
      event.threadID,
      event.messageID
    );
  }
}

// Info for a pasted link: uses YouTube's public oEmbed, no download needed
async function sendInfoFromApi(api, event, videoID) {
  try {
    const { data } = await axios.get("https://www.youtube.com/oembed", {
      params: { url: `https://youtu.be/${videoID}`, format: "json" },
      timeout: 15000
    });
    return api.sendMessage(
      {
        body:
          `✨ | Title: ${data.title}\n` +
          `🌐 | Channel: ${data.author_name}\n` +
          `🔗 | Video Url: https://youtu.be/${videoID}`,
        attachment: await streamFromUrl(`https://i.ytimg.com/vi/${videoID}/hqdefault.jpg`, "info_thumb.jpg")
      },
      event.threadID,
      event.messageID
    );
  } catch (e) {
    console.error(e);
    return api.sendMessage("❌ Failed to retrieve video info. Please try again later.", event.threadID, event.messageID);
  }
}

async function streamFromUrl(url, pathName) {
  const response = await axios.get(url, { responseType: "stream" });
  response.data.path = pathName;
  return response.data;
}
