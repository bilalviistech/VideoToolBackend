const express = require("express");
const multer = require("multer");
const ffmpeg = require("fluent-ffmpeg");
const ffmpegPath = require("ffmpeg-static");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const { v4: uuidv4 } = require("uuid");
const { promisify } = require("util");

ffmpeg.setFfmpegPath(ffmpegPath);
const ffprobeAsync = promisify(ffmpeg.ffprobe);

const app = express();
app.use(express.json());
app.use(cors());
app.use("/videos", express.static("uploads/processed"));
app.use("/watermarks", express.static("uploads/watermark"));

const DIRS = [
  "uploads/original",
  "uploads/processed",
  "uploads/watermark",
  "uploads/subtitles",
];
DIRS.forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// Store last known progress per job so late-joining clients catch up instantly
const jobProgress = new Map(); // jobId -> { percent, completed, error }

io.on("connection", (socket) => {
  console.log("User connected:", socket.id);
  socket.on("joinRoom", (jobId) => {
    socket.join(jobId);
    // Replay last known state so client never misses early events
    const state = jobProgress.get(jobId);
    if (state) {
      if (state.completed) {
        socket.emit("progress", { percent: 100 });
        socket.emit("completed", state.completed);
      } else if (state.error) {
        socket.emit("error", state.error);
      } else if (state.percent !== undefined) {
        socket.emit("progress", { percent: state.percent });
      }
    }
  });
  socket.on("disconnect", () => console.log("User disconnected:", socket.id));
});

/* ======================= STORAGE CONFIGS ======================= */

const makeStorage = (dest) =>
  multer.diskStorage({
    destination: (req, file, cb) => cb(null, dest),
    filename: (req, file, cb) => {
      const safe = file.originalname
        .replace(/\s+/g, "_")
        .replace(/[^a-zA-Z0-9._-]/g, "");
      cb(null, Date.now() + "-" + safe);
    },
  });

const uploadVideo = multer({
  storage: makeStorage("uploads/original"),
  fileFilter: (req, file, cb) =>
    file.mimetype.startsWith("video/")
      ? cb(null, true)
      : cb(new Error("Only video files are allowed"), false),
});

const uploadWatermark = multer({
  storage: makeStorage("uploads/watermark"),
  fileFilter: (req, file, cb) =>
    file.mimetype.startsWith("image/")
      ? cb(null, true)
      : cb(new Error("Only image files are allowed for watermark"), false),
});

const uploadSubtitle = multer({
  storage: makeStorage("uploads/subtitles"),
  fileFilter: (req, file, cb) => {
    const allowed = [".srt", ".ass", ".vtt", ".ssa"];
    const ext = path.extname(file.originalname).toLowerCase();
    return allowed.includes(ext)
      ? cb(null, true)
      : cb(new Error("Only .srt, .ass, .vtt subtitle files are allowed"), false);
  },
});

/* ======================= UPLOAD ROUTES ======================= */

app.post("/upload", uploadVideo.single("video"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  res.json({ message: "Uploaded successfully", file: req.file.filename });
});

app.post("/upload/watermark", uploadWatermark.single("watermark"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No watermark uploaded" });
  res.json({ message: "Watermark uploaded", file: req.file.filename });
});

app.post("/upload/subtitle", uploadSubtitle.single("subtitle"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No subtitle uploaded" });
  res.json({ message: "Subtitle uploaded", file: req.file.filename });
});

/* ======================= META / PROBE ======================= */

app.get("/meta/:filename", async (req, res) => {
  const inputPath = path.join(__dirname, "uploads/original", req.params.filename);
  if (!fs.existsSync(inputPath))
    return res.status(404).json({ error: "File not found" });
  try {
    const meta = await ffprobeAsync(inputPath);
    const videoStream = meta.streams.find((s) => s.codec_type === "video");
    res.json({
      duration: meta.format.duration,
      width: videoStream?.width,
      height: videoStream?.height,
      fps: videoStream?.r_frame_rate,
      size: meta.format.size,
      format: meta.format.format_name,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ======================= COLOR PRESETS ======================= */

const COLOR_PRESETS = {
  cinematic: `curves=r='0/0 0.5/0.45 1/0.9':b='0/0.05 1/0.85'`,
  warm: `curves=r='0/0 1/1.1':b='0/0 1/0.85'`,
  cool: `curves=r='0/0 1/0.85':b='0/0 1/1.1'`,
  bw: `hue=s=0`,
  forest: `curves=g='0/0 0.5/0.55 1/1':b='0/0 1/0.85'`,
  sunset: `curves=r='0/0.05 1/1.1':g='0/0 1/0.9':b='0/0 1/0.7'`,
  fade: `curves=all='0/0.08 1/0.92'`,
  vibrant: `eq=saturation=1.8:contrast=1.1`,
  matte: `curves=all='0/0.08 0.5/0.52 1/0.88'`,
};

/* ======================= PROCESS VIDEO ======================= */

app.post("/process", async (req, res) => {
  const jobId = uuidv4();
  res.json({ message: "Processing started", jobId });

  try {
    const {
      filename,
      trims = [],
      watermark = "",
      resolution = "",
      subtitles = "",
      watermarkPosition = "topLeft",
      // Audio
      audioVolume = 1.0,
      fadeIn = 0,
      fadeOut = 0,
      noiseReduction = false,
      normalize = false,
      bassBoost = false,
      // Effects
      blur = 0,
      brightness = 0,
      contrast = 1,
      saturation = 1,
      colorPreset = "",
    } = req.body;

    

    const inputPath = path.join(__dirname, "uploads/original", filename);
    if (!fs.existsSync(inputPath)) throw new Error("Input file not found");

    // Probe duration for fade-out calculation
    let videoDuration = 0;
    try {
      const meta = await ffprobeAsync(inputPath);
      videoDuration = parseFloat(meta.format.duration) || 0;
    } catch (_) {}

    const outputFilename = `output-${Date.now()}.mp4`;
    const outputPath = path.join(__dirname, "uploads/processed", outputFilename);

    let command = ffmpeg(inputPath);

    const filterSegments = [];
    let lastVideoLabel = "0:v";
    let lastAudioLabel = "0:a";
    let extraInputIndex = 1;

    // ── 1. TRIM / CONCAT (with per-segment mute support) ──
    if (trims.length > 0) {
      const validTrims = trims.filter(
        (t) => t.start !== undefined && t.end !== undefined && t.end > t.start
      );
      if (validTrims.length > 0) {
        validTrims.forEach((trim, i) => {
          // Video segment — always kept
          filterSegments.push(
            `[0:v]trim=start=${trim.start}:end=${trim.end},setpts=PTS-STARTPTS[v${i}]`
          );
          if (trim.muted) {
            // Muted: trim audio then replace with silence (anullsrc + atrim to match duration)
            const segDur = (trim.end - trim.start).toFixed(3);
            filterSegments.push(
              `[0:a]atrim=start=${trim.start}:end=${trim.end},asetpts=PTS-STARTPTS,volume=0[a${i}]`
            );
          } else {
            // Normal: trim audio as usual
            filterSegments.push(
              `[0:a]atrim=start=${trim.start}:end=${trim.end},asetpts=PTS-STARTPTS[a${i}]`
            );
          }
        });
        const concatInputs = validTrims.map((_, i) => `[v${i}][a${i}]`).join("");
        filterSegments.push(
          `${concatInputs}concat=n=${validTrims.length}:v=1:a=1[trimv][tria]`
        );
        lastVideoLabel = "trimv";
        lastAudioLabel = "tria";
      }
    }


    // ── 2. RESOLUTION ──
    if (resolution) {
      const [w, h] = resolution.split("x");
      filterSegments.push(`[${lastVideoLabel}]scale=${w}:${h}[scaledv]`);
      lastVideoLabel = "scaledv";
    }


    // ── 3. BLUR ──
    const blurVal = parseInt(blur, 10);
    if (blurVal > 0) {
      filterSegments.push(
        `[${lastVideoLabel}]boxblur=${blurVal}:${blurVal}[blurv]`
      );
      lastVideoLabel = "blurv";
    }


    // ── 4. COLOR EQ ──
    const bVal = parseFloat(brightness);
    const cVal = parseFloat(contrast);
    const sVal = parseFloat(saturation);
    if (bVal !== 0 || cVal !== 1 || sVal !== 1) {
      filterSegments.push(
        `[${lastVideoLabel}]eq=brightness=${bVal}:contrast=${cVal}:saturation=${sVal}[eqv]`
      );
      lastVideoLabel = "eqv";
    }

    // ── 5. COLOR PRESET ──
    if (colorPreset && COLOR_PRESETS[colorPreset]) {
      filterSegments.push(
        `[${lastVideoLabel}]${COLOR_PRESETS[colorPreset]}[presetv]`
      );
      lastVideoLabel = "presetv";
    }


    // ── 6. WATERMARK ──
    const wmPath = watermark
      ? path.join(__dirname, "uploads/watermark", watermark)
      : null;

      console.log("this si wmPath", wmPath);

    if (wmPath && fs.existsSync(wmPath)) {
      console.log("inside wmPath :", wmPath);
      const positionMap = {
        topLeft:     { x: "10",                   y: "10" },
        topRight:    { x: "main_w-overlay_w-10",   y: "10" },
        bottomLeft:  { x: "10",                   y: "main_h-overlay_h-10" },
        bottomRight: { x: "main_w-overlay_w-10",   y: "main_h-overlay_h-10" },
        center:      { x: "(main_w-overlay_w)/2",  y: "(main_h-overlay_h)/2" },
      };
      const pos = positionMap[watermarkPosition] || positionMap.topLeft;
      console.log("pos :", pos);
      command = command.input(wmPath);
      // filterSegments.push(`[${extraInputIndex}:v]scale=iw*0.15:-1[wm_scaled]`);
filterSegments.push(
  `[${extraInputIndex}:v]scale=150:-1,format=rgba[wm_scaled]`
);
      // filterSegments.push(
      //   `[${lastVideoLabel}][wm_scaled]overlay=x=${pos.x}:y=${pos.y}[wmv]`
      // );
filterSegments.push(
  `[${lastVideoLabel}][wm_scaled]overlay=x=${pos.x}:y=${pos.y}:format=auto[wmv]`
);
      lastVideoLabel = "wmv";
      extraInputIndex++;
    }


    // ── 7. SUBTITLES ──
    if (subtitles) {
      const subPath = path.join(__dirname, "uploads/subtitles", subtitles);
      if (fs.existsSync(subPath)) {
        const escapedSubPath = subPath
          .replace(/\\/g, "/")
          .replace(/^([A-Za-z]):/, (_, drive) => drive + "\\:");
        filterSegments.push(
          `[${lastVideoLabel}]subtitles='${escapedSubPath}'[subv]`
        );
        lastVideoLabel = "subv";
      }
    }

    // ── 8. AUDIO VOLUME ──
    const vol = parseFloat(audioVolume);
    if (vol !== 1.0) {
      filterSegments.push(`[${lastAudioLabel}]volume=${vol}[volA]`);
      lastAudioLabel = "volA";
    }

    // ── 9. NOISE REDUCTION ──
    if (noiseReduction) {
      filterSegments.push(`[${lastAudioLabel}]anlmdn[nrA]`);
      lastAudioLabel = "nrA";
    }

    // ── 10. NORMALIZE ──
    if (normalize) {
      filterSegments.push(`[${lastAudioLabel}]loudnorm[normA]`);
      lastAudioLabel = "normA";
    }

    // ── 11. BASS BOOST ──
    if (bassBoost) {
      filterSegments.push(
        `[${lastAudioLabel}]equalizer=f=100:width_type=o:width=2:g=6[bassA]`
      );
      lastAudioLabel = "bassA";
    }

    // ── 12. FADE IN / OUT ──
    const fadeInVal = parseFloat(fadeIn) || 0;
    const fadeOutVal = parseFloat(fadeOut) || 0;
    if (fadeInVal > 0 || fadeOutVal > 0) {
      let fadeChain = [];
      if (fadeInVal > 0) fadeChain.push(`afade=t=in:st=0:d=${fadeInVal}`);
      if (fadeOutVal > 0 && videoDuration > 0) {
        const fadeOutStart = Math.max(0, videoDuration - fadeOutVal);
        fadeChain.push(`afade=t=out:st=${fadeOutStart}:d=${fadeOutVal}`);
      }
      if (fadeChain.length > 0) {
        filterSegments.push(
          `[${lastAudioLabel}]${fadeChain.join(",")}[fadeA]`
        );
        lastAudioLabel = "fadeA";
      }
    }

    // ── APPLY FILTERS ──
    if (filterSegments.length > 0) {
      command = command.complexFilter(filterSegments.join(";"), [
        lastVideoLabel,
        lastAudioLabel,
      ]);
    }

    // Total duration to encode = sum of trim durations, or full video
    const validTrimsForDuration = (Array.isArray(trims) ? trims : []).filter(
      (t) => t.start !== undefined && t.end !== undefined && t.end > t.start
    );
    const totalOutputDuration =
      validTrimsForDuration.length > 0
        ? validTrimsForDuration.reduce((acc, t) => acc + (t.end - t.start), 0)
        : videoDuration;

    let lastEmitted = -1;

    command
      .on("start", (cmd) => {
        console.log("FFmpeg command:", cmd);
        io.to(jobId).emit("progress", { percent: 1 });
      })
      .on("progress", (progressData) => {
        let percent = 0;

        // Primary: use timemark (always available) — parse "HH:MM:SS.ms"
        if (progressData.timemark && totalOutputDuration > 0) {
          const parts = progressData.timemark.split(":").map(parseFloat);
          let currentSec = 0;
          if (parts.length === 3) {
            currentSec = parts[0] * 3600 + parts[1] * 60 + parts[2];
          } else if (parts.length === 2) {
            currentSec = parts[0] * 60 + parts[1];
          } else {
            currentSec = parts[0] || 0;
          }
          percent = Math.floor((currentSec / totalOutputDuration) * 100);
        }
        // Fallback: use native percent if valid
        else if (
          progressData.percent &&
          !isNaN(progressData.percent) &&
          progressData.percent > 0
        ) {
          percent = Math.floor(progressData.percent);
        }

        percent = Math.max(1, Math.min(99, percent));

        // Only emit if changed (avoid spamming same value)
        if (percent !== lastEmitted) {
          lastEmitted = percent;
          jobProgress.set(jobId, { percent });
          io.to(jobId).emit("progress", { percent });
          console.log(`Progress [${jobId}]: ${percent}% (timemark: ${progressData.timemark})`);
        }
      })
      .on("end", () => {
        const videoUrl = `http://localhost:5000/videos/${outputFilename}`;
        jobProgress.set(jobId, { percent: 100, completed: { file: outputFilename, url: videoUrl } });
        io.to(jobId).emit("progress", { percent: 100 });
        setTimeout(() => {
          io.to(jobId).emit("completed", { file: outputFilename, url: videoUrl });
          // Clean up after 5 min
          setTimeout(() => jobProgress.delete(jobId), 5 * 60 * 1000);
        }, 300);
        console.log("Processing completed:", outputFilename);
      })
      .on("error", (err) => {
        console.error("FFmpeg error:", err.message);
        const errPayload = { error: err.message };
        jobProgress.set(jobId, { error: errPayload });
        io.to(jobId).emit("error", errPayload);
        setTimeout(() => jobProgress.delete(jobId), 60 * 1000);
      })
      .save(outputPath);
  } catch (err) {
    console.error("Process error:", err);
    io.to(jobId).emit("error", { error: err.message });
  }
});

/* ======================= START ======================= */
server.listen(5000, () => {
  console.log("Server running on http://localhost:5000");
});