import express from 'express';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { config } from '../../../config/env.js';
import { FoodItem } from '../admin/models/food.model.js';
import { FoodRestaurant } from '../restaurant/models/restaurant.model.js';

const router = express.Router();
const SITE_NAME = 'Minutekart';
const FALLBACK_IMAGE = '/minutekart-logo.jpg';

const escapeHtml = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const uploadRoot = path.resolve(
    process.platform === 'win32' && config.uploadPath.startsWith('/var/www/')
        ? `C:${config.uploadPath}`
        : config.uploadPath
);

// Some records point at uploads that no longer exist; a dead og:image means no picture at all.
const isUsableImage = (image) => {
    if (typeof image !== 'string' || !image) return false;
    if (/^https?:\/\//i.test(image)) return true;
    if (!image.startsWith('/uploads/')) return false;
    return fs.existsSync(path.join(uploadRoot, path.basename(image)));
};

const findDish = (id, filter = {}) =>
    mongoose.isObjectIdOrHexString(id)
        ? FoodItem.findOne({ ...filter, _id: id, approvalStatus: 'approved' })
            .select('name image restaurantId')
            .lean()
        : null;

const findRestaurant = (idOrSlug) => {
    const value = String(idOrSlug || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const match = mongoose.isObjectIdOrHexString(value)
        ? { _id: value }
        : { restaurantNameNormalized: { $in: [value, value.replace(/-/g, ' ').replace(/\s+/g, ' ')] } };
    return FoodRestaurant.findOne({ ...match, status: 'approved' })
        .select('restaurantName restaurantNameNormalized profileImage coverImages')
        .lean();
};

/** Preview page for a restaurant, or for one of its dishes when "dish" is given. */
const sendPreview = (req, res, restaurant, dish) => {
    // The restaurant page turns "-" into a space, so names that contain one only resolve by id.
    const name = restaurant.restaurantNameNormalized || '';
    const slug = !name || name.includes('-') ? String(restaurant._id) : name.replace(/\s+/g, '-');
    const target = `/food/user/restaurants/${encodeURIComponent(slug)}${dish ? `?dish=${dish._id}` : ''}`;

    const host = req.get('host');
    const isLocal = /^(localhost|127\.0\.0\.1)(:|$)/.test(host || '');
    const origin = `${isLocal ? 'http' : 'https'}://${host}`;
    const image = [dish?.image, restaurant.profileImage, ...(restaurant.coverImages || [])].find(isUsableImage)
        || FALLBACK_IMAGE;

    const title = escapeHtml(dish ? dish.name : restaurant.restaurantName);
    const description = escapeHtml(
        dish ? `${restaurant.restaurantName} on ${SITE_NAME}` : `Order online on ${SITE_NAME}`
    );
    const imageUrl = escapeHtml(new URL(image, origin).href);
    const sharePath = dish ? `dish/${dish._id}` : `restaurant/${restaurant._id}`;
    const pageUrl = escapeHtml(`${origin}/api/v1/food/share/${sharePath}`);
    const href = escapeHtml(target);

    res.set('Cache-Control', 'public, max-age=300');
    return res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE_NAME}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${pageUrl}">
<meta property="og:image" content="${imageUrl}">
<meta property="og:image:alt" content="${title}">
<meta name="twitter:card" content="summary_large_image">
</head>
<body>
<a id="open" href="${href}">Open ${title}</a>
<script>location.replace(document.getElementById('open').href)</script>
</body>
</html>`);
};

/**
 * Links shared for a dish or restaurant. Chat apps read the Open Graph tags to draw the preview
 * card (they do not run the SPA's JavaScript); people are redirected to the real page.
 */
router.get('/dish/:id', async (req, res, next) => {
    try {
        const dish = await findDish(req.params.id);
        const restaurant = dish ? await findRestaurant(dish.restaurantId) : null;
        if (!restaurant) return res.redirect(302, '/food/user');
        return sendPreview(req, res, restaurant, dish);
    } catch (error) {
        return next(error);
    }
});

// nginx can also send chat-app crawlers here for /food/user/restaurants/:slug[?dish=id].
router.get('/restaurant/:idOrSlug', async (req, res, next) => {
    try {
        const restaurant = await findRestaurant(req.params.idOrSlug);
        if (!restaurant) return res.redirect(302, '/food/user');
        const dish = await findDish(req.query.dish, { restaurantId: restaurant._id });
        return sendPreview(req, res, restaurant, dish);
    } catch (error) {
        return next(error);
    }
});

export default router;
