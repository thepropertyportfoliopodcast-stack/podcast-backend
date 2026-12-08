const { errorResponse, successResponse, validationErrorResponse } = require("../utils/httpResponses");
const { v4: uuidv4 } = require('uuid');
const catchAsync = require("../middleware/asyncHandler");
const { uploadFileToSpaces, deleteFileFromSpaces } = require("../services/storageService");
const prisma = require("../config/database");
const { getMediaDurationFromBuffer } = require("../services/mediaDurationService");
const { createUniqueSlug } = require("../utils/slug");
const { enqueueEpisodeTranscription, STATUS: TRANSCRIPT_STATUS } = require("../services/transcriptionService");

const EPISODE_PUBLICATION = Object.freeze({
  DRAFT: "DRAFT",
  SCHEDULED: "SCHEDULED",
  PUBLISHED: "PUBLISHED",
});

const normalizePublicationStatus = (value, fallback = EPISODE_PUBLICATION.PUBLISHED) => {
  const status = String(value || fallback).trim().toUpperCase();
  return Object.values(EPISODE_PUBLICATION).includes(status) ? status : EPISODE_PUBLICATION.PUBLISHED;
};

const parseScheduleDate = (value) => {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw episodeError("Choose a valid scheduled publication date and time.");
  if (date.getTime() <= Date.now()) throw episodeError("Scheduled publication must be in the future.");
  return date;
};

const hasMeaningfulContent = (value) => {
  const normalized = String(value ?? "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return Boolean(normalized && normalized !== "null" && normalized !== "undefined");
};

const parseStringArray = (value) => {
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map(String).map((item) => item.trim()).filter(Boolean);
  } catch {
    // Accept newline-separated dashboard values.
  }
  return value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
};

const normalizeCategories = (value) => {
  let entries = Array.isArray(value) ? value : [];
  if (!Array.isArray(value)) {
    const rawValue = String(value ?? "").trim();
    if (!rawValue) return [];
    try {
      const parsed = JSON.parse(rawValue);
      entries = Array.isArray(parsed) ? parsed : [rawValue];
    } catch {
      entries = [rawValue];
    }
  }
  const unique = new Map();
  entries.forEach((entry) => {
    const category = String(entry).trim();
    if (category && !unique.has(category.toLocaleLowerCase())) unique.set(category.toLocaleLowerCase(), category);
  });
  return [...unique.values()];
};

const requestFile = (req, fieldname) => Array.isArray(req.files)
  ? req.files.find((file) => file.fieldname === fieldname)
  : req.files?.[fieldname]?.[0];

const parseHeroPhones = (value) => {
  if (!value) return [];
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed.slice(0, 20) : [];
  } catch {
    return [];
  }
};

const isEpisodeArtwork = (url, episode) => !url || url === episode.thumbnail || url === episode.homepageThumbnail || url === episode.websiteThumbnail;

const episodeError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function episodeSaveError(res, error) {
  if (["P2021", "P2022"].includes(error.code)) return errorResponse(res, "The episode database schema is out of date. Apply the backend database migrations and regenerate Prisma before saving episodes.", 503);
  if (["P2003", "P2025"].includes(error.code)) return errorResponse(res, "The selected podcast or episode no longer exists. Refresh the page and select it again.", 404);
  return errorResponse(res, error.message || "Unable to save the episode", error.statusCode || 500);
}

// Upload and validate before opening a database transaction. Persist the episode
// and all of its phone records together so a failed save cannot leave a duplicate.
async function prepareEpisodeHeroPhones(req, episode, enabled, previousEpisode = episode) {
  const existing = episode.id ? await prisma.heroPhone.findMany({ where: { episodeId: episode.id } }) : [];
  const isDraft = episode.publicationStatus === EPISODE_PUBLICATION.DRAFT;
  const definitions = enabled ? (req.body.heroPhones === undefined ? existing : parseHeroPhones(req.body.heroPhones)) : [];
  if (enabled && !definitions.length && !isDraft) throw episodeError("Add at least one Home_Page_Hero_Phone item or turn the option off");
  const pending = definitions.map((entry, index) => {
    const definition = entry && typeof entry === "object" ? entry : {};
    const current = definition.uuid ? existing.find((phone) => phone.uuid === definition.uuid) : null;
    const title = String(definition.title || "").trim() || episode.title;
    const youtubeVideoUrl = String(definition.youtubeVideoUrl || "").trim() || episode.youtubeUrl || "";
    if (!isDraft && (!title || !youtubeVideoUrl)) throw episodeError(`Hero phone ${index + 1} needs a title and full YouTube video URL`);
    return { definition, current, index, data: {
      title,
      description: Object.prototype.hasOwnProperty.call(definition, "description") ? String(definition.description ?? "").trim() || null : current?.description || episode.description || null,
      thumbnail: current?.thumbnail && !isEpisodeArtwork(current.thumbnail, previousEpisode)
        ? current.thumbnail : episode.homepageThumbnail || episode.thumbnail || "",
      shortVideo: definition.removeShortVideo ? null : current?.shortVideo || null,
      youtubeShortUrl: String(definition.youtubeShortUrl || "").trim() || null,
      youtubeVideoUrl,
      displayOrder: index,
      isActive: definition.isActive !== false,
    } };
  });
  const obsolete = [];
  for (const item of pending) {
    for (const [field, input] of [["thumbnail", `heroPhoneThumbnail_${item.index}`], ["shortVideo", `heroPhoneVideo_${item.index}`]]) {
      const file = requestFile(req, input);
      if (!file) continue;
      const url = await uploadFileToSpaces(file);
      if (!url) throw episodeError(`Hero phone ${item.index + 1} ${field === "thumbnail" ? "thumbnail" : "preview video"} upload failed. Please reselect the file and try again.`, 502);
      item.data[field] = url;
      if (item.current?.[field]) obsolete.push(item.current[field]);
    }
    if (item.definition.removeShortVideo && item.current?.shortVideo) obsolete.push(item.current.shortVideo);
  }
  const kept = new Set(pending.map((item) => item.current?.id).filter(Boolean));
  const removed = existing.filter((phone) => !kept.has(phone.id));
  obsolete.push(...removed.flatMap((phone) => [phone.thumbnail, phone.shortVideo]));
  return {
    async save(db, episodeId) {
      const saved = [];
      for (const { current, data } of pending) {
        saved.push(current
          ? await db.heroPhone.update({ where: { id: current.id }, data: { ...data, episodeId } })
          : await db.heroPhone.create({ data: { uuid: uuidv4(), ...data, episodeId } }));
      }
      if (removed.length) await db.heroPhone.deleteMany({ where: { id: { in: removed.map((phone) => phone.id) } } });
      return saved;
    },
    async cleanup() {
      const retained = new Set(pending.flatMap((item) => [item.data.thumbnail, item.data.shortVideo]));
      await Promise.all([...new Set(obsolete)].filter((url) => !isEpisodeArtwork(url, episode) && !retained.has(url)).map((url) => deleteFileFromSpaces(url)));
    },
  };
}




exports.AddPodcast = catchAsync(async (req, res) => {
  try {
    const { name, author, cast, description, email, language, seoTitle, seoDescription, primaryKeyword, secondaryKeywords } = req.body;

    if ((description || "").length > 200 || (seoDescription || "").length > 200) {
      return errorResponse(res, "Description and meta description must be 200 characters or fewer", 400);
    }

    if (!name || !description) {
      return errorResponse(res, "Name and description are required", 401);
    }

    if (!req.file) {
      return errorResponse(res, "Thumbnail is required", 401);
    }

    // Upload thumbnail file to Spaces or wherever
    const thumbnailKey = await uploadFileToSpaces(req.file);

    // Build podcast data object
    const podcastData = {
      uuid: uuidv4(),
      slug: await createUniqueSlug(prisma, "podcast", name),
      name,
      thumbnail: thumbnailKey,
      description,
      seoTitle: seoTitle?.trim() || null,
      seoDescription: seoDescription?.trim() || null,
      primaryKeyword: primaryKeyword?.trim() || null,
      secondaryKeywords: secondaryKeywords?.trim() || null,
      author: author || undefined,  // Optional; Prisma default will apply if undefined
      email: email || undefined,
      language: language ? (typeof language === "string" ? JSON.parse(language) : language) : undefined,
      cast: undefined, // will be set below if valid
    };

    if (cast) {
      try {
        const castArray = typeof cast === "string" ? JSON.parse(cast) : cast;
        if (!Array.isArray(castArray)) {
          return errorResponse(res, "Cast must be an array of strings", 400);
        }
        podcastData.cast = castArray;
      } catch {
        return errorResponse(res, "Invalid Cast format. Must be a JSON array.", 400);
      }
    }

    const newPodcast = await prisma.podcast.create({ data: podcastData });

    return successResponse(res, "Podcast created successfully!", 201, newPodcast);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return errorResponse(res, "A podcast with this name already exists", 409);
    }
    console.error("Error in AddPodcast:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.GetAllPodcasts = catchAsync(async (req, res) => {
  try {
    const data = await prisma.podcast.findMany()
    // console.log("data", data)
    if (!data) {
      return errorResponse(res, "Podcasts not found", 404);
    }
    successResponse(res, "Podcasts Retrieved successfully", 200, data);
  } catch (error) {
    console.log("Podcast get error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.GetAllPodcastswithFiles = catchAsync(async (req, res) => {
  try {
    const data = await prisma.podcast.findMany({
      include: {
        episodes: { omit: { transcriptWords: true, transcriptSegments: true } },
      },
      orderBy: {
        createdAt: "asc",
      },
    });
    if (!data) {
      return errorResponse(res, "Podcasts not found", 404);
    }
    successResponse(res, "Podcasts Retrieved successfully", 200, data);
  } catch (error) {
    console.log("Podcast get error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.PodcastsDetail = catchAsync(async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) {
      return errorResponse(res, "UUID is required", 400);
    }
    const data = await prisma.podcast.findUnique({
      where: {
        uuid: id,
      },
      include: {
        episodes: {
          omit: { transcriptWords: true, transcriptSegments: true },
          orderBy: {
            createdAt: "asc", // Oldest first
          },
        },
      },
    });
    if (!data) {
      return errorResponse(res, "Podcasts not found", 404);
    }
    successResponse(res, "Podcasts Retrieved successfully", 200, data);
  } catch (error) {
    console.log("Podcast get error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.UpdatePodcast = catchAsync(async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, author, cast, email, language, seoTitle, seoDescription, primaryKeyword, secondaryKeywords } = req.body;
    if ((description || "").length > 200 || (seoDescription || "").length > 200) {
      return errorResponse(res, "Description and meta description must be 200 characters or fewer", 400);
    }
    // console.log("language", language);
    const dataToUpdate = {};

    if (name) dataToUpdate.name = name;
    if (description) dataToUpdate.description = description;
    if (author !== undefined) dataToUpdate.author = author;
    if (email !== undefined) dataToUpdate.email = email;
    if (seoTitle !== undefined) dataToUpdate.seoTitle = seoTitle.trim() || null;
    if (seoDescription !== undefined) dataToUpdate.seoDescription = seoDescription.trim() || null;
    if (primaryKeyword !== undefined) dataToUpdate.primaryKeyword = primaryKeyword.trim() || null;
    if (secondaryKeywords !== undefined) dataToUpdate.secondaryKeywords = secondaryKeywords.trim() || null;
    if (language !== undefined) {
      try {
        dataToUpdate.language =
          typeof language === "string" ? JSON.parse(language) : language;
        if (!Array.isArray(dataToUpdate.language)) {
          return errorResponse(res, "language must be an array of strings", 400);
        }
      } catch {
        return errorResponse(res, "Invalid language format. Must be JSON array.", 400);
      }
    }

    if (cast !== undefined) {
      try {
        const castArray = typeof cast === "string" ? JSON.parse(cast) : cast;
        if (!Array.isArray(castArray)) {
          return errorResponse(res, "Cast must be an array of strings", 400);
        }
        dataToUpdate.cast = castArray;
      } catch {
        return errorResponse(res, "Invalid cast format. Must be JSON array.", 400);
      }
    }
    // console.log("datatoupdate", dataToUpdate);

    // Fetch existing podcast
    const existingPodcast = await prisma.podcast.findUnique({
      where: { uuid: id },
    });

    if (!existingPodcast) {
      return errorResponse(res, "Podcast not found", 404);
    }

    // Handle thumbnail update only if a new file comes in.
    // Upload the new file and save it FIRST — never delete the old file
    // before the replacement is safely uploaded and persisted.
    let previousThumbnail = null;
    if (req.file) {
      const newThumbnailKey = await uploadFileToSpaces(req.file);
      if (!newThumbnailKey) {
        return errorResponse(res, "Thumbnail upload failed. The existing image was kept.", 502);
      }
      dataToUpdate.thumbnail = newThumbnailKey;
      previousThumbnail = existingPodcast.thumbnail;
    }

    // Update in DB
    const updated = await prisma.podcast.update({
      where: { uuid: id },
      data: dataToUpdate,
    });

    // Clean up the old file AFTER the update succeeds. A failure here should
    // never block the response — the record already points at the new image.
    if (previousThumbnail && previousThumbnail !== updated.thumbnail) {
      const oldDeleted = await deleteFileFromSpaces(previousThumbnail);
      if (!oldDeleted) console.warn(`Failed to delete old podcast thumbnail for ${id}:`, previousThumbnail);
    }

    return successResponse(res, "Podcast updated successfully", 200, updated);
  } catch (error) {
    console.error("UpdatePodcast error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.DisablePodcast = catchAsync(async (req, res) => {
  try {
    const { id } = req.params;

    // Fetch podcast and its episodes
    const podcast = await prisma.podcast.findUnique({
      where: { uuid: id },
    });

    if (!podcast) {
      return errorResponse(res, "Podcast not found", 404);
    }

    // Determine the new isDeleted state (toggle)
    const newIsDeletedState = !podcast.isDeleted;

    // Update episodes
    await prisma.episode.updateMany({
      where: { podcastId: podcast.id },
      data: { isDeleted: newIsDeletedState },
    });

    // Update podcast
    const updatedPodcast = await prisma.podcast.update({
      where: { uuid: id },
      data: { isDeleted: newIsDeletedState },
    });

    const action = newIsDeletedState ? "disabled" : "enabled";

    return successResponse(
      res,
      `Podcast and episodes ${action} successfully`,
      200,
      updatedPodcast
    );
  } catch (error) {
    console.error("DisablePodcast error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.AddEpisode = catchAsync(async (req, res) => {
  try {
    const {
      title,
      slug,
      description,
      topic,
      podcastId,
      detail,
      timestamps,
      youtubeUrl,
      transcript,
      transcriptSyncOffsetMs,
      topicsCovered,
      reelLinks,
      size,
      link,
      audio,
      audioSize,
      mimefield,
      duration,
      durationInSec,
      episodeNumber,
      seoTitle,
      seoDescription,
      primaryKeyword,
      secondaryKeywords
      ,hostSlugs
      ,guestHostSlugs
      ,spotifyLink
      ,publishedDate
      ,isFeatured
      ,relatedEpisodeUuids
      ,homePageHeroPhone
      ,publicationStatus
      ,scheduledAt
    } = req.body;

    const targetPublicationStatus = normalizePublicationStatus(publicationStatus);
    const isDraft = targetPublicationStatus === EPISODE_PUBLICATION.DRAFT;
    let parsedScheduledAt = null;
    try {
      if (targetPublicationStatus === EPISODE_PUBLICATION.SCHEDULED) parsedScheduledAt = parseScheduleDate(scheduledAt);
    } catch (error) { return errorResponse(res, error.message, 400); }
    if (targetPublicationStatus === EPISODE_PUBLICATION.SCHEDULED && !parsedScheduledAt) return errorResponse(res, "Choose a future date and time to schedule this episode.", 400);
    const thumbnailFile = requestFile(req, "thumbnail");
    const categories = normalizeCategories(topic);

    if ((description || "").length > 200 || (seoDescription || "").length > 200) {
      return errorResponse(res, "Description and meta description must be 200 characters or fewer", 400);
    }

    if (!hasMeaningfulContent(title) || !podcastId) {
      return errorResponse(
        res,
        "An episode title and podcast are required, including for drafts",
        400
      );
    }

    if (!isDraft && (!hasMeaningfulContent(description) || !hasMeaningfulContent(detail) || (!hasMeaningfulContent(link) && !hasMeaningfulContent(youtubeUrl)) || !categories.length || !hasMeaningfulContent(audio) || !thumbnailFile)) {
      return errorResponse(
        res,
        "Publishing requires a title, description, details, category, RSS artwork, audio and a YouTube or video link",
        400
      );
    }

    const parsedPodcastId = Number(podcastId);
    if (!Number.isSafeInteger(parsedPodcastId) || parsedPodcastId <= 0) return errorResponse(res, "Select a valid podcast before saving the episode", 400);
    const podcast = await prisma.podcast.findUnique({ where: { id: parsedPodcastId } });
    if (!podcast || podcast.isDeleted) return errorResponse(res, "The selected podcast was not found", 404);

    let thumbnail = "";
    // console.log("req.files", req.files);
    if (thumbnailFile) {
      thumbnail = await uploadFileToSpaces(thumbnailFile);
      if (!thumbnail) {
        return errorResponse(res, "RSS episode artwork upload failed. Check the configured image storage.", 502);
      }
    }
    let homepageThumbnail = null;
    const homepageThumbnailFile = requestFile(req, "homepageThumbnail");
    if (homepageThumbnailFile) {
      homepageThumbnail = await uploadFileToSpaces(homepageThumbnailFile);
      if (!homepageThumbnail) {
        return errorResponse(res, "Homepage hero image upload failed. Check the configured image storage.", 502);
      }
    }
    let websiteThumbnail = null;
    const websiteThumbnailFile = requestFile(req, "websiteThumbnail");
    if (websiteThumbnailFile) {
      websiteThumbnail = await uploadFileToSpaces(websiteThumbnailFile);
      if (!websiteThumbnail) {
        return errorResponse(res, "Website card thumbnail upload failed. Check the configured image storage.", 502);
      }
    }
    if (String(req.body.sharedWebsiteArtwork).toLowerCase() === "true" && websiteThumbnail) homepageThumbnail = websiteThumbnail;
    // console.log("thumbnail", thumbnail);

    const episodeData = {
      uuid: uuidv4(),
      slug: await createUniqueSlug(prisma, "episode", slug?.trim() || title, { preserveEpisodeNumber: Boolean(slug?.trim()) }),
      title: title.trim(),
      description: hasMeaningfulContent(description) ? description : "",
      publicationStatus: targetPublicationStatus,
      scheduledAt: parsedScheduledAt,
      seoTitle: seoTitle?.trim() || null,
      seoDescription: seoDescription?.trim() || null,
      primaryKeyword: primaryKeyword?.trim() || null,
      secondaryKeywords: secondaryKeywords?.trim() || null,
      topic: categories.join(", ") || "Uncategorised",
      categories,
      duration: duration ? Math.round(Number(duration)) : 0,
      durationInSec: durationInSec ? Math.round(Number(durationInSec)) : 0,
      episodeNumber: episodeNumber ? Math.round(Number(episodeNumber)) : null,
      mimefield: mimefield || "",
      size:
        size !== undefined && size !== null && size !== ""
          ? BigInt(Math.round(Number(size)))
          : null,
      thumbnail,
      homepageThumbnail,
      websiteThumbnail,
      link: link || null,
      audio,
      audioStatus: audio ? "COMPLETED" : "PENDING",
      audioSize:
        audioSize !== undefined && audioSize !== null && audioSize !== ""
          ? BigInt(Math.round(Number(audioSize)))
          : null,
      podcast: {
        connect: { id: Number(podcastId) },
      },
      detail: hasMeaningfulContent(detail) ? detail : null,
      timestamps,
      youtubeUrl: youtubeUrl?.trim() || null,
      transcript: transcript || null,
      transcriptIsManual: Boolean(transcript?.trim()),
      transcriptStatus: targetPublicationStatus === EPISODE_PUBLICATION.PUBLISHED ? TRANSCRIPT_STATUS.QUEUED : TRANSCRIPT_STATUS.PENDING,
      transcriptLanguage: "en",
      transcriptSyncOffsetMs: Number.isFinite(Number.parseInt(transcriptSyncOffsetMs, 10))
        ? Math.max(-300000, Math.min(300000, Number.parseInt(transcriptSyncOffsetMs, 10)))
        : 0,
      topicsCovered: parseStringArray(topicsCovered),
      reelLinks: parseStringArray(reelLinks),
      hostSlugs: parseStringArray(hostSlugs),
      guestHostSlugs: parseStringArray(guestHostSlugs),
      spotifyLink: spotifyLink?.trim() || null,
      isFeatured: String(isFeatured).toLowerCase() === "true",
      relatedEpisodeUuids: parseStringArray(relatedEpisodeUuids).slice(0, 4),
      ...(publishedDate ? { createdAt: new Date(`${publishedDate}T00:00:00.000Z`) } : {}),
    };

    const phones = await prepareEpisodeHeroPhones(req, episodeData, String(homePageHeroPhone).toLowerCase() === "true");
    const { newEpisode, heroPhones } = await prisma.$transaction(async (db) => {
      const newEpisode = await db.episode.create({ data: episodeData });
      const heroPhones = await phones.save(db, newEpisode.id);
      return { newEpisode, heroPhones };
    });
    if (targetPublicationStatus === EPISODE_PUBLICATION.PUBLISHED) {
      await enqueueEpisodeTranscription(newEpisode.id).catch((error) => {
        console.error(`Unable to queue transcript for episode ${newEpisode.id}:`, error);
      });
    }

    return successResponse(res, isDraft ? "Episode draft saved successfully" : "Episode published successfully", 201, { ...newEpisode, heroPhones });
  } catch (error) {
    console.error("Error in AddEpisode:", error);
    return episodeSaveError(res, error);
  }
});

exports.GetAllEpisodes = catchAsync(async (req, res) => {
  try {
    const data = await prisma.episode.findMany({
      omit: { transcriptWords: true, transcriptSegments: true },
      include: {
        podcast: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    if (!data || data.length === 0) {
      return errorResponse(res, "Files not found", 404);
    }

    return successResponse(res, "Files retrieved successfully", 200, data);
  } catch (error) {
    console.error("File retrieval error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.GetEpisodeByUUID = catchAsync(async (req, res) => {
  try {
    const { id } = req.params;
    if (!id) {
      return errorResponse(res, "UUID is required", 400);
    }
    const file = await prisma.episode.findUnique({
      where: { uuid: id },
      include: {
        podcast: true,
        heroPhones: { orderBy: [{ displayOrder: "asc" }, { createdAt: "asc" }] },
      },
    });
    if (!file) {
      return errorResponse(res, "File not found", 404);
    }
    return successResponse(res, "File retrieved successfully", 200, file);
  } catch (error) {
    console.error("Get file error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.UpdateEpisode = catchAsync(async (req, res) => {
  try {
    const { id } = req.params;
    const {
      title,
      slug,
      description,
      topic,
      detail,
      timestamps,
      youtubeUrl,
      transcript,
      topicsCovered,
      reelLinks,
      link,
      audio,
      audioSize,
      duration,
      durationInSec,
      episodeNumber,
      mimefield,
      size,
      spotifyLink,
      appleLink,
      seoTitle,
      seoDescription,
      primaryKeyword,
      secondaryKeywords,
      hostSlugs,
      guestHostSlugs,
      publishedDate,
      isFeatured,
      relatedEpisodeUuids,
      homePageHeroPhone,
      transcriptSyncOffsetMs,
      publicationStatus,
      scheduledAt,
    } = req.body;

    // console.log("req.body", req.body);
    const isValidString = (val) =>
      typeof val === "string" &&
      val.trim() !== "" &&
      val.trim().toLowerCase() !== "null" &&
      val.trim().toLowerCase() !== "undefined";

    if ((description || "").length > 200 || (seoDescription || "").length > 200) {
      return errorResponse(res, "Description and meta description must be 200 characters or fewer", 400);
    }

    const existingEpisode = await prisma.episode.findUnique({
      where: { uuid: id },
      include: { heroPhones: true },
    });

    if (!existingEpisode) {
      return errorResponse(res, "Episode not found", 404);
    }

    const targetPublicationStatus = publicationStatus === undefined
      ? normalizePublicationStatus(existingEpisode.publicationStatus)
      : normalizePublicationStatus(publicationStatus);
    let parsedScheduledAt = undefined;
    try {
      if (targetPublicationStatus === EPISODE_PUBLICATION.SCHEDULED) parsedScheduledAt = parseScheduleDate(scheduledAt || existingEpisode.scheduledAt);
    } catch (error) { return errorResponse(res, error.message, 400); }
    if (targetPublicationStatus === EPISODE_PUBLICATION.SCHEDULED && !parsedScheduledAt) return errorResponse(res, "Choose a future date and time to schedule this episode.", 400);
    const isPublishingDraft = normalizePublicationStatus(existingEpisode.publicationStatus) === EPISODE_PUBLICATION.DRAFT
      && targetPublicationStatus === EPISODE_PUBLICATION.PUBLISHED;
    const thumbnailFile = requestFile(req, "thumbnail");
    const homepageThumbnailFile = requestFile(req, "homepageThumbnail");
    const websiteThumbnailFile = requestFile(req, "websiteThumbnail");

    if (isPublishingDraft || targetPublicationStatus === EPISODE_PUBLICATION.SCHEDULED) {
      const effectiveTitle = title === undefined ? existingEpisode.title : title;
      const effectiveDescription = description === undefined ? existingEpisode.description : description;
      const effectiveDetail = detail === undefined ? existingEpisode.detail : detail;
      const effectiveCategories = topic === undefined
        ? normalizeCategories(existingEpisode.categories?.length ? existingEpisode.categories : existingEpisode.topic)
        : normalizeCategories(topic);
      const effectiveYoutubeUrl = youtubeUrl === undefined ? existingEpisode.youtubeUrl : youtubeUrl;
      const effectiveLink = isValidString(link) ? link : existingEpisode.link;
      const effectiveAudio = isValidString(audio) ? audio : existingEpisode.audio;
      const hasArtwork = Boolean(thumbnailFile || existingEpisode.thumbnail);

      if (!hasMeaningfulContent(effectiveTitle) || !hasMeaningfulContent(effectiveDescription) || !hasMeaningfulContent(effectiveDetail) || !effectiveCategories.length || (!hasMeaningfulContent(effectiveLink) && !hasMeaningfulContent(effectiveYoutubeUrl)) || !hasMeaningfulContent(effectiveAudio) || !hasArtwork) {
        return errorResponse(
          res,
          "Complete the title, description, details, category, RSS artwork, audio and a YouTube or video link before publishing",
          400
        );
      }
    }

    const updates = {};
    let previousRssThumbnail = null;
    let previousHomepageThumbnail = null;
    let previousWebsiteThumbnail = null;

    if (title?.trim()) updates.title = title.trim();
    if (description !== undefined) updates.description = hasMeaningfulContent(description) ? description : "";
    if (topic !== undefined) {
      const categories = normalizeCategories(topic);
      updates.categories = categories;
      updates.topic = categories.join(", ") || "Uncategorised";
    }
    if (publicationStatus !== undefined) updates.publicationStatus = targetPublicationStatus;
    if (publicationStatus !== undefined || scheduledAt !== undefined) updates.scheduledAt = targetPublicationStatus === EPISODE_PUBLICATION.SCHEDULED ? parsedScheduledAt : null;
    if (seoTitle !== undefined) updates.seoTitle = seoTitle.trim() || null;
    if (seoDescription !== undefined) updates.seoDescription = seoDescription.trim() || null;
    if (primaryKeyword !== undefined) updates.primaryKeyword = primaryKeyword.trim() || null;
    if (secondaryKeywords !== undefined) updates.secondaryKeywords = secondaryKeywords.trim() || null;
    if (detail !== undefined) updates.detail = hasMeaningfulContent(detail) ? detail : null;
    if (timestamps !== undefined) updates.timestamps = timestamps || null;
    if (youtubeUrl !== undefined) updates.youtubeUrl = youtubeUrl.trim() || null;
    if (transcript !== undefined) {
      updates.transcript = transcript || null;
      updates.transcriptIsManual = Boolean(transcript?.trim());
    }
    if (transcriptSyncOffsetMs !== undefined) {
      const parsedOffset = Number.parseInt(transcriptSyncOffsetMs, 10);
      if (Number.isFinite(parsedOffset)) updates.transcriptSyncOffsetMs = Math.max(-300000, Math.min(300000, parsedOffset));
    }
    if (topicsCovered !== undefined) updates.topicsCovered = parseStringArray(topicsCovered);
    if (reelLinks !== undefined) updates.reelLinks = parseStringArray(reelLinks);
    if (hostSlugs !== undefined) updates.hostSlugs = parseStringArray(hostSlugs);
    if (guestHostSlugs !== undefined) updates.guestHostSlugs = parseStringArray(guestHostSlugs);
    if (isFeatured !== undefined) updates.isFeatured = String(isFeatured).toLowerCase() === "true";
    if (relatedEpisodeUuids !== undefined) updates.relatedEpisodeUuids = parseStringArray(relatedEpisodeUuids).filter((uuid) => uuid !== id).slice(0, 4);
    if (duration !== undefined) updates.duration = Math.round(Number(duration));
    if (durationInSec !== undefined) updates.durationInSec = Math.round(Number(durationInSec));
    if (episodeNumber !== undefined) updates.episodeNumber = episodeNumber === "" ? null : Math.round(Number(episodeNumber));
    if (publishedDate) updates.createdAt = new Date(`${publishedDate}T00:00:00.000Z`);
    else if (isPublishingDraft) updates.createdAt = new Date();
    if (slug !== undefined || isPublishingDraft) {
      updates.slug = await createUniqueSlug(prisma, "episode", slug?.trim() || title || existingEpisode.title, {
        excludeId: existingEpisode.id,
        preserveEpisodeNumber: Boolean(slug?.trim()),
      });
    }
    if (mimefield !== undefined) updates.mimefield = mimefield;
    if (size !== undefined && size !== null && size !== "") updates.size = BigInt(Math.round(Number(size)));
    
    if (isValidString(spotifyLink) && spotifyLink.trim() !== existingEpisode.spotifyLink) {
      updates.spotifyLink = spotifyLink.trim();
    }
    if (isValidString(appleLink) && appleLink.trim() !== existingEpisode.appleLink) {
      updates.appleLink = appleLink.trim();
    }

    // Handle thumbnail update only if new file comes
    if (thumbnailFile) {
      const newThumbUrl = await uploadFileToSpaces(thumbnailFile);
      if (!newThumbUrl) {
        return errorResponse(res, "RSS episode artwork upload failed. The existing image was kept.", 502);
      }
      updates.thumbnail = newThumbUrl;
      previousRssThumbnail = existingEpisode.thumbnail;
    }

    if (homepageThumbnailFile) {
      const newHomepageThumbnail = await uploadFileToSpaces(homepageThumbnailFile);
      if (!newHomepageThumbnail) {
        return errorResponse(res, "Homepage hero image upload failed. The existing image was kept.", 502);
      }
      updates.homepageThumbnail = newHomepageThumbnail;
      previousHomepageThumbnail = existingEpisode.homepageThumbnail;
    }

    if (websiteThumbnailFile) {
      const newWebsiteThumbnail = await uploadFileToSpaces(websiteThumbnailFile);
      if (!newWebsiteThumbnail) {
        return errorResponse(res, "Website card thumbnail upload failed. The existing image was kept.", 502);
      }
      updates.websiteThumbnail = newWebsiteThumbnail;
      previousWebsiteThumbnail = existingEpisode.websiteThumbnail;
    }

    if (String(req.body.sharedWebsiteArtwork).toLowerCase() === "true" && updates.websiteThumbnail) {
      updates.homepageThumbnail = updates.websiteThumbnail;
      previousHomepageThumbnail = existingEpisode.homepageThumbnail;
    }

    const isValidLink =
      typeof link === "string" &&
      link.trim() !== "" &&
      link.trim().toLowerCase() !== "null" &&
      link.trim().toLowerCase() !== "undefined";

    if (isValidLink && link.trim() !== existingEpisode.link) {
      updates.link = link.trim();
    }

    const isValidAudio =
      typeof audio === "string" &&
      audio.trim() !== "" &&
      audio.trim().toLowerCase() !== "null" &&
      audio.trim().toLowerCase() !== "undefined";
    const audioChanged = isValidAudio && audio.trim() !== existingEpisode.audio;

    if (audioChanged) {
      updates.audio = audio.trim();
      updates.audioStatus = "COMPLETED";
    }
    if (audioSize !== undefined && audioSize !== null && audioSize !== "") {
      updates.audioSize = BigInt(Math.round(Number(audioSize)));
    }

    const phones = await prepareEpisodeHeroPhones(req, { ...existingEpisode, ...updates }, homePageHeroPhone === undefined ? existingEpisode.heroPhones.length > 0 : String(homePageHeroPhone).toLowerCase() === "true", existingEpisode);
    const { updatedEpisode, heroPhones } = await prisma.$transaction(async (db) => {
      const updatedEpisode = await db.episode.update({ where: { uuid: id }, data: updates });
      const heroPhones = await phones.save(db, updatedEpisode.id);
      return { updatedEpisode, heroPhones };
    });
    await phones.cleanup();
    if (updates.link && existingEpisode.link && updates.link !== existingEpisode.link) await deleteFileFromSpaces(existingEpisode.link);
    if (audioChanged && existingEpisode.audio) await deleteFileFromSpaces(existingEpisode.audio);
    const retainedArtwork = new Set([updatedEpisode.thumbnail, updatedEpisode.homepageThumbnail, updatedEpisode.websiteThumbnail, ...heroPhones.map((phone) => phone.thumbnail)]);
    if (previousRssThumbnail && !retainedArtwork.has(previousRssThumbnail)) {
      const oldRssThumbnailDeleted = await deleteFileFromSpaces(previousRssThumbnail);
      if (!oldRssThumbnailDeleted) console.warn("Failed to delete old RSS episode artwork");
    }
    if (previousHomepageThumbnail && !retainedArtwork.has(previousHomepageThumbnail)) {
      const oldHomepageThumbnailDeleted = await deleteFileFromSpaces(previousHomepageThumbnail);
      if (!oldHomepageThumbnailDeleted) console.warn("Failed to delete old homepage hero image");
    }
    if (previousWebsiteThumbnail && !retainedArtwork.has(previousWebsiteThumbnail)) {
      const oldWebsiteThumbnailDeleted = await deleteFileFromSpaces(previousWebsiteThumbnail);
      if (!oldWebsiteThumbnailDeleted) console.warn("Failed to delete old website card thumbnail");
    }
    if ((audioChanged || isPublishingDraft) && targetPublicationStatus === EPISODE_PUBLICATION.PUBLISHED) {
      await enqueueEpisodeTranscription(updatedEpisode.id, { force: true }).catch((error) => {
        console.error(`Unable to requeue transcript for episode ${updatedEpisode.id}:`, error);
      });
    }

    const responseMessage = targetPublicationStatus === EPISODE_PUBLICATION.DRAFT
      ? "Episode draft saved successfully"
      : isPublishingDraft
        ? "Episode published successfully"
        : "Episode updated successfully";
    return successResponse(res, responseMessage, 200, { ...updatedEpisode, heroPhones });
  } catch (error) {
    console.error("Error in UpdateEpisode:", error);
    return episodeSaveError(res, error);
  }
});

exports.DeleteEpisode = catchAsync(async (req, res) => {
  try {
    const { id } = req.params;

    const episode = await prisma.episode.findUnique({
      where: { uuid: id },
      include: { heroPhones: true },
    });

    if (!episode) {
      return errorResponse(res, "Episode not found", 404);
    }

    const newIsDeletedState = !episode.isDeleted

    await prisma.episode.update({
      where: { uuid: id },
      data: { isDeleted: newIsDeletedState },
    });

    return successResponse(res, "Episode soft-deleted successfully", 200);
  } catch (error) {
    console.error("DeleteEpisode error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.PermanentDeleteEpisode = catchAsync(async (req, res) => {
  try {
    const { id } = req.params;

    const episode = await prisma.episode.findUnique({
      where: { uuid: id },
      include: { heroPhones: true },
    });

    if (!episode) {
      return errorResponse(res, "Episode not found", 404);
    }

    await prisma.$transaction([
      prisma.distributionStatus.deleteMany({ where: { episodeId: episode.id } }),
      prisma.episode.delete({ where: { uuid: id } }),
    ]);

    const urlsToDelete = [episode.thumbnail, episode.homepageThumbnail, episode.websiteThumbnail, episode.link, episode.audio, ...episode.heroPhones.flatMap((phone) => [phone.thumbnail, phone.shortVideo]).filter((url) => !isEpisodeArtwork(url, episode))].filter(Boolean);
    const results = await Promise.allSettled(urlsToDelete.map((url) => deleteFileFromSpaces(url)));
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed) console.warn("PermanentDeleteEpisode: failed to delete some files", { failed });

    return successResponse(res, "Episode permanently deleted successfully", 200);
  } catch (error) {
    console.error("PermanentDeleteEpisode error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.UploadCheck = catchAsync(async (req, res) => {
  try {
    if (!req.file) {
      return res.status(500).json({ error: 'File toh bhej bhai' });
    }
    const fileKey = await uploadFileToSpaces(req.file);
    if (fileKey) {
      res.status(200).json({ fileKey });
    } else {
      res.status(500).json({ error: 'Upload failed' });
    }
  } catch (error) {
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.DeleteCheck = catchAsync(async (req, res) => {
  try {
    const {url} = req.body;
    console.log("req.body", req.body);
    if (!url) {
      return res.status(500).json({ error: 'File URL toh bhej bhai' });
    }
    const fileKey = await deleteFileFromSpaces(url);
    if (fileKey) {
      res.status(200).json({
        status: true,
        message: "Code chal gaya"
      });
    } else {
      res.status(500).json({ 
        status: false,
        message: 'Code nhi chala' 
      });
    }
  } catch (error) {
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.AddGuide = catchAsync(async (req, res) => {
  try {    
    const { title, description, author, language, pages } = req.body;

    if (!req.files || !req.files.guide) {
      return errorResponse(res, "Guide file is required", 401);
    }

    const link = await uploadFileToSpaces(req.files.guide[0]);

    let thumbnail = "";
    if (req.files.thumbnail) {
      thumbnail = await uploadFileToSpaces(req.files.thumbnail[0]);
    }

    const newGuide = await prisma.guide.create({
      data: {
        uuid: uuidv4(),
        title,
        description,
        author: author || "The Property Portfolio Podcast",
        link,
        language: language ? (typeof language === "string" ? JSON.parse(language) : language) : undefined,
        thumbnail,
        pages: Number(pages) || null,
      },
    });

    return successResponse(res, "Guide uploaded successfully", 201, newGuide);
  } catch (error) {
    console.error("Error in AddGuide:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.UpdateGuide = catchAsync(async (req, res) => {
  try {
    const { id } = req.params;
    const dataToUpdate = {};
    const { title, description, author, language, pages } = req.body;

    if (title) dataToUpdate.title = title;
    if (description) dataToUpdate.description = description;
    if (author !== undefined) dataToUpdate.author = author;
    if (language !== undefined) {
      dataToUpdate.language = typeof language === "string" ? JSON.parse(language) : language;
    }
    if (pages !== undefined) dataToUpdate.pages = Number(pages);

    const existingData = await prisma.guide.findUnique({
      where: { uuid: id },
    });

    if (!existingData) {
      return errorResponse(res, "Guide not found", 404);
    }

    // Upload new files FIRST, and only delete the old ones AFTER the DB
    // update succeeds — a delete failure should never block the update.
    let previousThumbnail = null;
    let previousGuideLink = null;

    if (req.files?.thumbnail?.[0]) {
      const fileKey = await uploadFileToSpaces(req.files.thumbnail[0]);
      if (!fileKey) {
        return errorResponse(res, "Thumbnail upload failed. The existing image was kept.", 502);
      }
      dataToUpdate.thumbnail = fileKey;
      previousThumbnail = existingData.thumbnail;
    }

    if (req.files?.guide?.[0]) {
      const fileKey = await uploadFileToSpaces(req.files.guide[0]);
      if (!fileKey) {
        return errorResponse(res, "Guide file upload failed. The existing file was kept.", 502);
      }
      dataToUpdate.link = fileKey;
      previousGuideLink = existingData.link;
    }

    const updatedGuide = await prisma.guide.update({
      where: { uuid: id },
      data: dataToUpdate,
    });

    if (previousThumbnail && previousThumbnail !== updatedGuide.thumbnail) {
      const oldThumbnailDeleted = await deleteFileFromSpaces(previousThumbnail);
      if (!oldThumbnailDeleted) console.warn(`Failed to delete old guide thumbnail for ${id}:`, previousThumbnail);
    }
    if (previousGuideLink && previousGuideLink !== updatedGuide.link) {
      const oldGuideDeleted = await deleteFileFromSpaces(previousGuideLink);
      if (!oldGuideDeleted) console.warn(`Failed to delete old guide file for ${id}:`, previousGuideLink);
    }

    return successResponse(res, "Guide updated successfully", 200, updatedGuide);
  } catch (error) {
    console.error("UpdateGuide error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});

exports.GetAllGuides = catchAsync(async (req, res) => {
  try {
    const data = await prisma.guide.findMany()
    if (!data) {
      return errorResponse(res, "Guides not found", 404);
    }
    successResponse(res, "Guides Retrieved successfully", 200, data);
  } catch (error) {
    console.log("Guides get error:", error);
    return errorResponse(res, error.message || "Internal Server Error", 500);
  }
});
