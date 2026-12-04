const { errorResponse } = require("../utils/httpResponses");
const catchAsync = require("../middleware/asyncHandler");
const prisma = require("../config/database");
const { create } = require("xmlbuilder2");
const { encodeMediaUrl } = require("../utils/mediaUrl");
const { createHash } = require("node:crypto");

const publicArtworkUrl = (req, kind, uuid, sourceUrl) => {
  const protocol = req.protocol === "https" ? "https" : "http";
  const version = createHash("sha256").update(String(sourceUrl || "")).digest("hex").slice(0, 16);
  const sourcePath = String(sourceUrl || "").split(/[?#]/, 1)[0];
  const extension = sourcePath.match(/\.(?:jpe?g|png)$/i)?.[0] || "";
  return `${protocol}://${req.get("host")}/rss/artwork/${kind}/${encodeURIComponent(uuid)}/${version}${extension}`;
};

const fetchArtworkSource = async (url, method) => {
  let source;
  try {
    source = new URL(url);
  } catch {
    throw new Error("Podcast artwork URL is invalid.");
  }
  const host = source.hostname.toLowerCase();
  if (source.protocol !== "https:" || (!host.endsWith(".amazonaws.com") && !host.endsWith(".backblazeb2.com"))) {
    throw new Error("Podcast artwork must be hosted by the configured public image storage.");
  }

  const response = await fetch(source.toString(), {
    method,
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Artwork storage returned HTTP ${response.status}.`);
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().startsWith("image/")) throw new Error("Artwork storage did not return an image.");

  const modifiedAt = response.headers.get("last-modified")
    || (Number.isFinite(Number(response.headers.get("x-bz-upload-timestamp")))
      ? new Date(Number(response.headers.get("x-bz-upload-timestamp"))).toUTCString()
      : null);
  return { response, contentType, modifiedAt };
};

exports.getRssArtwork = catchAsync(async (req, res) => {
  const { kind, uuid } = req.params;
  let record;
  if (kind === "podcast") {
    record = await prisma.podcast.findUnique({
      where: { uuid },
      select: { thumbnail: true, createdAt: true, isDeleted: true },
    });
  } else if (kind === "episode") {
    record = await prisma.episode.findUnique({
      where: { uuid },
      select: { thumbnail: true, createdAt: true, isDeleted: true, podcast: { select: { thumbnail: true } } },
    });
  } else {
    return errorResponse(res, "Artwork not found", 404);
  }

  if (!record || record.isDeleted) return errorResponse(res, "Artwork not found", 404);
  const sourceUrls = [...new Set([record.thumbnail, record.podcast?.thumbnail].filter(Boolean))];
  if (!sourceUrls.length) return errorResponse(res, "Artwork not found", 404);

  try {
    let artwork;
    let lastError;
    for (const sourceUrl of sourceUrls) {
      try {
        artwork = await fetchArtworkSource(sourceUrl, req.method === "HEAD" ? "HEAD" : "GET");
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!artwork) throw lastError || new Error("Artwork is unavailable.");
    const { response, contentType, modifiedAt: sourceModifiedAt } = artwork;
    const sourceLength = Number(response.headers.get("content-length"));
    if (Number.isSafeInteger(sourceLength) && sourceLength > 15 * 1024 * 1024) {
      return errorResponse(res, "Artwork exceeds the supported size", 502);
    }
    const image = req.method === "HEAD" ? null : Buffer.from(await response.arrayBuffer());
    if (image && image.length > 15 * 1024 * 1024) return errorResponse(res, "Artwork exceeds the supported size", 502);
    res.status(200);
    res.set({
      "Content-Type": contentType,
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=86400",
    });
    const modifiedAt = sourceModifiedAt || (record.createdAt instanceof Date ? record.createdAt.toUTCString() : null);
    if (modifiedAt) res.set("Last-Modified", modifiedAt);
    if (Number.isSafeInteger(sourceLength) && sourceLength > 0) res.set("Content-Length", String(sourceLength));
    else if (image) res.set("Content-Length", String(image.length));
    const etag = response.headers.get("etag");
    const checksum = response.headers.get("x-bz-content-sha1");
    if (etag) res.set("ETag", etag);
    else if (checksum && !checksum.startsWith("unverified:")) res.set("ETag", `\"${checksum}\"`);
    if (req.method === "HEAD") return res.end();
    return res.end(image);
  } catch (error) {
    console.error("RSS artwork proxy failed:", error.message);
    return errorResponse(res, "Artwork is temporarily unavailable", 502);
  }
});

const escapeHtml = (value = "") =>
  value
    .toString()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

const htmlToPlainText = (value) => {
  if (!value) return "";
  return value
    .toString()
    .replace(/\r\n/g, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<\/(ul|ol)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
};

const normalizeEpisodeSizeToBytes = (size) => {
  if (size === null || size === undefined || size === "") return null;
  const s = typeof size === "bigint" ? size : BigInt(Math.round(Number(size)));
  if (s <= 0n) return null;
  if (s > 10000n) return s;
  return s * 1048576n;
};

exports.getpodcastLists = catchAsync(async (req, res) => {
  const podcastId = req.params.podcastId;

  // ✅ Apple & Spotify dono ke liye DEFAULT audio rakho
  const type = req.params.type === "video" ? "video" : "audio";

  const podcast = await prisma.podcast.findUnique({
    where: {
      uuid: podcastId,
      isDeleted: false,
    },
  });

  if (!podcast) {
    return errorResponse(res, "Podcast deleted or not available", 404);
  }

  const episodes = await prisma.episode.findMany({
    where: {
      podcastId: podcast.id,
      isDeleted: false,
      publicationStatus: "PUBLISHED",
      ...(type === "video"
        ? { link: { not: null } }
        : { audio: { not: null } }),
    },
    include: { podcast: true },

    // ✅ Apple rule: oldest first
    orderBy: { createdAt: "asc" },
  });

  if (!episodes.length) {
    return errorResponse(res, "No episodes found", 404);
  }

  const feed = create({ version: "1.0", encoding: "UTF-8" })
    .ele("rss", {
      version: "2.0",
      "xmlns:itunes": "http://www.itunes.com/dtds/podcast-1.0.dtd",
      "xmlns:googleplay": "http://www.google.com/schemas/play-podcasts/1.0",
      "xmlns:content": "http://purl.org/rss/1.0/modules/content/",
    })
    .ele("channel");

  // ===============================
  // ✅ CHANNEL (STABLE FOR APPLE)
  // ===============================
  const podcastDescription = podcast.description || podcast.name;

  feed.ele("title").txt(podcast.name).up();
  feed.ele("link").txt("https://thepropertyportfolio.com.au/episode").up();
  feed.ele("description").txt(podcastDescription).up();
  feed.ele("language").txt("en-au").up();
  feed.ele("itunes:author").txt(podcast.author || "The Property Portfolio Podcast").up();
  feed.ele("itunes:summary").txt(podcastDescription).up();
  feed.ele("itunes:subtitle").txt(podcast.name).up();
  feed.ele("itunes:explicit").txt("no").up();

  // ✅ REQUIRED by Apple
  feed.ele("itunes:type").txt("episodic").up();

  feed
    .ele("itunes:owner")
    .ele("itunes:name")
    .txt(podcast.author || "The Property Portfolio Podcast")
    .up()
    .ele("itunes:email")
    .txt(podcast.email || "thepropertyportfoliopodcast@gmail.com")
    .up()
    .up();

  feed
    .ele("itunes:category", { text: "Business" })
    .ele("itunes:category", { text: "Investing" })
    .up()
    .up();

  // ✅ Podcast artwork (cache-safe)
  if (podcast.thumbnail) {
    const showArtworkUrl = publicArtworkUrl(req, "podcast", podcast.uuid, podcast.thumbnail);
    feed
      .ele("image")
      .ele("url")
      .txt(showArtworkUrl)
      .up()
      .ele("title")
      .txt(podcast.name)
      .up()
      .ele("link")
      .txt("https://thepropertyportfolio.com.au/episode")
      .up()
      .up();
    feed
      .ele("itunes:image")
      .att("href", showArtworkUrl)
      .up();
  }

  // ===============================
  // ✅ EPISODES
  // ===============================
  episodes.forEach((ep, index) => {
    const item = feed.ele("item");

    const detailHtml = ep.detail || "";
    const timestampsHtml = ep.timestamps || "";

    const detailText = htmlToPlainText(detailHtml);
    const timestampsText = htmlToPlainText(timestampsHtml);
    const detailHasTimestamps =
      /\btimestamps?\b/i.test(detailText) ||
      /\btimestamp\b/i.test(detailText) ||
      (timestampsText && detailText.includes(timestampsText));

    const contentEncoded = [
      ep.description
        ? `<p><strong>Description</strong></p><p>${escapeHtml(ep.description)}</p>`
        : "",
      detailHtml ? `<p><strong>Details</strong></p>${detailHtml}` : "",
      timestampsHtml && !detailHasTimestamps ? `<p><strong>Timestamps</strong></p>${timestampsHtml}` : "",
    ]
      .filter(Boolean)
      .join("");

    const plainDescriptionParts = [];
    if (ep.description) plainDescriptionParts.push(ep.description.trim());
    if (detailText) plainDescriptionParts.push(detailText);
    if (timestampsText && !detailHasTimestamps) {
      plainDescriptionParts.push(`TIMESTAMPS\n${timestampsText}`);
    }
    const plainDescription = plainDescriptionParts.filter(Boolean).join("\n---\n");

    // ===============================
    // ✅ ENCLOSURE (TYPE BASED)
    // ===============================
    let enclosureUrl;
    let mimeType;

    if (type === "video") {
      // ⚠️ Apple Podcasts video RSS alag hota hai
      enclosureUrl = encodeMediaUrl(ep.link);
      mimeType = "video/mp4";
    } else {
      // ✅ Apple + Spotify safe
      enclosureUrl = encodeMediaUrl(ep.audio);
      mimeType = "audio/mpeg";
    }

    item.ele("title").txt(ep.title).up();
    item.ele("description").txt(plainDescription).up();
    item.ele("itunes:summary").txt(plainDescription).up();
    item.ele("itunes:subtitle").txt(ep.description || ep.title).up();
    item.ele("googleplay:description").txt(plainDescription).up();
    if (contentEncoded) {
      item.ele("content:encoded").dat(contentEncoded).up();
    }
    item.ele("link").txt(`https://thepropertyportfolio.com.au/podcast/${ep.uuid}`).up();

    // ✅ Stable GUID (very important)
    item.ele("guid", { isPermaLink: "false" }).txt(ep.uuid).up();

    item.ele("pubDate").txt(new Date(ep.createdAt).toUTCString()).up();
    item.ele("itunes:duration").txt(ep.durationInSec?.toString() || "60").up();
    item.ele("itunes:explicit").txt("no").up();
    item.ele("itunes:season").txt(ep.season || 1).up();
    item.ele("itunes:episode").txt(ep.episodeNumber || index + 1).up();
    item.ele("itunes:episodeType").txt("full").up();

    // Podcast apps fetch artwork with HEAD requests; proxy it so storage metadata is exposed consistently.
    const episodeArtwork = ep.thumbnail || podcast.thumbnail;
    if (episodeArtwork) {
      item
        .ele("itunes:image")
        .att("href", publicArtworkUrl(req, "episode", ep.uuid, episodeArtwork))
        .up();
    }

    const sizeBytes = normalizeEpisodeSizeToBytes(
      type === "video" ? ep.size : ep.audioSize
    );
    const lengthBytes = sizeBytes ? sizeBytes.toString() : null;

    const enclosure = item.ele("enclosure").att("url", enclosureUrl).att("type", mimeType);
    if (lengthBytes) enclosure.att("length", lengthBytes);
    enclosure.up();
  });

  const xml = feed.end({ prettyPrint: true });
  res.set("Content-Type", "application/rss+xml");
  res.send(xml);
});



// exports.getpodcastLists = catchAsync(async (req, res) => {
//    const podcast = await prisma.podcast.findUnique({
//       where: { uuid: req.params.uuid },
//       include: { files: true }
//    });

//    if (!podcast) {
//       return errorResponse(res, "Podcast not found", 404);
//    }

//    const feed = create({ version: '1.0', encoding: 'UTF-8' })
//       .ele('rss', {
//          version: '2.0',
//          'xmlns:itunes': 'http://www.itunes.com/dtds/podcast-1.0.dtd',
//          'xmlns:googleplay': 'http://www.google.com/schemas/play-podcasts/1.0'
//       })
//       .ele('channel')
//          .ele('title').txt(podcast.name).up()
//          .ele('link').txt(`https://yourdomain.com/podcast/${podcast.uuid}`).up()
//          .ele('description').txt(podcast.description || '').up()
//          .ele('language').txt(podcast.language || 'en').up()
//          .ele('itunes:author').txt(podcast?.author || podcast?.Author || process.env.APP_NAME || "PODCAST").up()
//          .ele('itunes:summary').txt(podcast.description || '').up()
//          .ele('itunes:explicit').txt(podcast.explicit ? 'yes' : 'no').up()
//          .ele('itunes:owner')
//             .ele('itunes:name').txt(podcast.author || 'Owner').up()
//             .ele('itunes:email').txt(podcast.email || 'owner@example.com').up()
//          .up()
//          .ele('itunes:image').att('href', podcast.thumbnail || 'https://yourdomain.com/default-thumbnail.png').up();

//    // Loop through episodes
//    podcast.files.forEach(ep => {
//       const item = feed.ele('item');
//       item.ele('title').txt(ep.title || '').up();
//       item.ele('description').txt(ep.description || '').up();
//       item.ele('guid').txt(ep.uuid || ep.createdAt).up();
//       item.ele('pubDate').txt(new Date(ep.createdAt).toUTCString()).up();
//       item.ele('itunes:duration').txt(ep.durationInSeconds?.toString() || ep.duration*60 || '60' ).up();
//       item.ele('itunes:explicit').txt('no').up();
//       if (ep.thumbnail) {
//          item.ele('itunes:image').att('href', ep.thumbnail).up();
//       }
//       const sizeinBytes = ep.size * 1048576;
//       item.ele('enclosure', {
//          url: ep.link,
//          type: ep.mime || 'audio/mpeg', // Use audio/mp4 or video/mp4 if video
//          length: sizeinBytes?.toString() || '' // Optional but recommended
//       }).up();
//    });

//    const xml = feed.end({ prettyPrint: true });
//    res.set('Content-Type', 'application/rss+xml');
//    res.send(xml);
// });
