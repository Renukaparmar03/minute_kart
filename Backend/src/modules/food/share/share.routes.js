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

/**
 * Link shared for a dish. Chat apps read the Open Graph tags to draw the preview card
 * (they do not run the SPA's JavaScript); people are redirected to the dish page.
 */
router.get('/dish/:id', async (req, res, next) => {
    try {
        const { id } = req.params;
        const dish = mongoose.Types.ObjectId.isValid(id)
            ? await FoodItem.findOne({ _id: id, approvalStatus: 'approved' })
                .select('name image restaurantId')
                .lean()
            : null;
        const restaurant = dish
            ? await FoodRestaurant.findOne({ _id: dish.restaurantId, status: 'approved' })
                .select('restaurantName restaurantNameNormalized profileImage coverImages')
                .lean()
            : null;

        if (!restaurant) return res.redirect(302, '/food/user');

        const slug = String(restaurant.restaurantNameNormalized || restaurant._id).replace(/\s+/g, '-');
        const target = `/food/user/restaurants/${encodeURIComponent(slug)}?dish=${dish._id}`;

        const host = req.get('host');
        const isLocal = /^(localhost|127\.0\.0\.1)(:|$)/.test(host || '');
        const origin = `${isLocal ? 'http' : 'https'}://${host}`;
        const image = [dish.image, restaurant.profileImage, ...(restaurant.coverImages || [])].find(isUsableImage)
            || FALLBACK_IMAGE;

        const title = escapeHtml(dish.name);
        const description = escapeHtml(`${restaurant.restaurantName} on ${SITE_NAME}`);
        const imageUrl = escapeHtml(new URL(image, origin).href);
        const pageUrl = escapeHtml(`${origin}${req.originalUrl.split('?')[0]}`);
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
<meta name="twitter:card" content="summary">
</head>
<body>
<a id="open" href="${href}">Open ${title}</a>
<script>location.replace(document.getElementById('open').href)</script>
</body>
</html>`);
    } catch (error) {
        return next(error);
    }
});

export default router;
