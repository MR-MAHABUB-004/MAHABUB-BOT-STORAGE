const axios = require("axios");
const fs = require("fs");
const path = require("path");
const { pipeline } = require("stream/promises");

// API: GET /YouTube?url=<youtube link>&format=<quality or audio format>
// Returns JSON: { success, title, thumbnail, format, type, streamUrl, size, expiresIn }
// streamUrl is a temporary link (valid ~5 min) to the file cached on the API server.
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
    version: "2.2.0",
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

// Every video quality the API supports, best first, with its pixel height.
const VIDEO_LADDER = [
  { q: "4k", h: 2160 },
  { q: "1440", h: 1440 },
  { q: "1080", h: 1080 },
  { q: "720", h: 720 },
  { q: "480", h: 480 },
  { q: "320", h: 320 },
  { q: "240", h: 240 },
  { q: "144", h: 144 }
];

// Qualities to try, best first, starting at VIDEO_QUALITY and stepping down
// whenever the file is too big for Messenger or a quality fails.
function getVideoQualities() {
  const want = VIDEO_LADDER.find((v) => v.q === String(VIDEO_QUALITY).toLowerCase())?.h
    ?? parseInt(VIDEO_QUALITY, 10);
  const start = VIDEO_LADDER.findIndex((v) => v.h <= want);
  return VIDEO_LADDER.slice(start === -1 ? VIDEO_LADDER.length - 1 : start).map((v) => v.q);
}

// Asks the API to convert + cache the video. Resolves { title, streamUrl, size }.
async function getMedia(videoID, format) {
  const res = await axios.get(DOWNLOAD_API, {
    params: { url: `https://youtu.be/${videoID}`, format },
    timeout: 300000, // conversion can take up to a minute or more
    validateStatus: () => true
  });

  const json = res.data;
  if (!json || typeof json !== "object") {
    throw new Error(`Unexpected API response (status ${res.status})`);
  }
  console.log("[ytb] API replied:", JSON.stringify(json).slice(0, 300));

  if (!json.success) {
    throw new Error(json.message || json.error || `API error (status ${res.status})`);
  }
  if (!json.streamUrl) {
    throw new Error("API did not return a streamUrl");
  }

  return {
    title: json.title || "YouTube",
    streamUrl: json.streamUrl,
    size: Number(json.size) || 0
  };
}

// Streams the cached file straight to disk (no big buffers in RAM)
async function downloadToFile(url, filePath) {
  const res = await axios.get(url, {
    responseType: "stream",
    timeout: 60000,
    validateStatus: () => true
  });
  if (res.status !== 200) {
    res.data.destroy();
    throw new Error(
      res.status === 410 ? "Stream link expired before download" : `Stream returned status ${res.status}`
    );
  }
  await pipeline(res.data, fs.createWriteStream(filePath));
  return fs.statSync(filePath).size;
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
        console.log(`[ytb] ${videoID} ${q}: ${(m.size / 1048576).toFixed(1)} MB`);
        if (!m.size || m.size <= MAX_SIZE) break; // small enough, stop here
      } catch (err) {
        // This quality failed (API error, timeout...) -> try the next one
        lastError = err;
        console.log(`[ytb] ${videoID} ${q} failed: ${err.message}`);
      }
    }

    if (!media) throw lastError || new Error("All formats failed");

    // Still too big for Messenger -> send the temporary link instead
    if (media.size > MAX_SIZE) {
      return api.sendMessage(
        `⚠️ File is too large to upload (${(media.size / 1048576).toFixed(1)} MB).\n` +
          `• Title: ${media.title}\n🔗 ${media.streamUrl}\n(link expires in 5 minutes)`,
        event.threadID,
        event.messageID
      );
    }

    const realSize = await downloadToFile(media.streamUrl, filePath);
    if (realSize < 1000) throw new Error(`Downloaded file is too small (${realSize} bytes)`);

    if (realSize > MAX_SIZE) {
      fs.unlinkSync(filePath);
      return api.sendMessage(
        `⚠️ File is too large to upload (${(realSize / 1048576).toFixed(1)} MB).\n` +
          `• Title: ${media.title}\n🔗 ${media.streamUrl}\n(link expires in 5 minutes)`,
        event.threadID,
        event.messageID
      );
    }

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
