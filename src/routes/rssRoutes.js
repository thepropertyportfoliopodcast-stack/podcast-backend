const { getpodcastLists, getRssArtwork } = require("../controllers/rssController");
const { verifyToken } = require("../middleware/authenticate");
const router = require("express").Router();
router.all("/rss/artwork/:kind/:uuid/:version", getRssArtwork);
router.get("/rss/:type/podcasts/:podcastId", getpodcastLists);
module.exports = router;
