import { v2 as cloudinary } from 'cloudinary';
import { uploadBufferDetailed } from '../../../../services/cloudinary.service.js';
import { FoodLandingSettings } from '../models/landingSettings.model.js';

// Uploads are stored locally, so this Cloudinary cleanup (for old assets) can throw
// synchronously when no credentials are configured. It must never fail the request.
const destroyQuietly = async (publicId, resourceType) => {
    try {
        await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
    } catch {
        // ignore
    }
};

export const getLandingSettings = async () => {
    let doc = await FoodLandingSettings.findOne().lean();
    if (!doc) {
        doc = (await FoodLandingSettings.create({})).toObject();
    }
    return doc;
};

export const updateLandingSettings = async (payload) => {
    const doc = await FoodLandingSettings.findOneAndUpdate({}, payload, {
        new: true,
        upsert: true
    }).lean();
    return doc;
};

// Videos saved before multi-upload only have the single headerVideoUrl field.
const getStoredHeaderVideos = (settings) => {
    if (settings?.headerVideos?.length) return [...settings.headerVideos];
    return settings?.headerVideoUrl
        ? [{ url: settings.headerVideoUrl, publicId: settings.headerVideoPublicId || '' }]
        : [];
};

const saveHeaderVideos = (videos) => updateLandingSettings({
    headerVideos: videos,
    headerVideoUrl: videos[0]?.url || '',
    headerVideoPublicId: videos[0]?.publicId || ''
});

export const uploadLandingHeaderVideo = async (file) => {
    if (!file?.buffer) {
        throw new Error('Video file is required');
    }

    const existing = await getLandingSettings();
    const uploaded = await uploadBufferDetailed(file.buffer, {
        folder: 'food/landing/header-video',
        resourceType: 'video'
    });

    return saveHeaderVideos([
        ...getStoredHeaderVideos(existing),
        { url: uploaded.secure_url, publicId: uploaded.public_id || '' }
    ]);
};

// Removes one video when an index is given, otherwise all of them.
export const deleteLandingHeaderVideo = async (videoIndex) => {
    const existing = await getLandingSettings();
    const videos = getStoredHeaderVideos(existing);

    if (videoIndex === undefined) return saveHeaderVideos([]);

    const idx = Number(videoIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= videos.length) {
        throw new Error('Invalid video index');
    }
    videos.splice(idx, 1);
    return saveHeaderVideos(videos);
};

export const uploadLandingHeaderImages = async (files) => {
    if (!files || files.length === 0) {
        throw new Error('Image files are required');
    }

    const existing = await getLandingSettings();
    const currentImages = existing.headerImages || [];
    const currentPublicIds = existing.headerImagesPublicIds || [];

    const uploadedUrls = [];
    const uploadedPublicIds = [];

    for (const file of files) {
        if (!file.buffer) continue;
        const uploaded = await uploadBufferDetailed(file.buffer, {
            folder: 'food/landing/header-images',
            resourceType: 'image'
        });
        if (uploaded?.secure_url) {
            uploadedUrls.push(uploaded.secure_url);
            uploadedPublicIds.push(uploaded.public_id || '');
        }
    }

    return updateLandingSettings({
        headerImages: [...currentImages, ...uploadedUrls],
        headerImagesPublicIds: [...currentPublicIds, ...uploadedPublicIds]
    });
};

export const deleteLandingHeaderImage = async (imageIndex) => {
    const existing = await getLandingSettings();
    const currentImages = [...(existing.headerImages || [])];
    const currentPublicIds = [...(existing.headerImagesPublicIds || [])];

    const idx = parseInt(imageIndex, 10);
    if (isNaN(idx) || idx < 0 || idx >= currentImages.length) {
        throw new Error('Invalid image index');
    }

    const publicId = currentPublicIds[idx];
    if (publicId) {
        await destroyQuietly(publicId, 'image');
    }

    currentImages.splice(idx, 1);
    currentPublicIds.splice(idx, 1);

    return updateLandingSettings({
        headerImages: currentImages,
        headerImagesPublicIds: currentPublicIds
    });
};

export const uploadCartBanner = async (file) => {
    if (!file?.buffer) {
        throw new Error('Image file is required');
    }

    const existing = await getLandingSettings();
    const uploaded = await uploadBufferDetailed(file.buffer, {
        folder: 'food/landing/cart-banner',
        resourceType: 'image'
    });

    if (existing?.cartBannerImagePublicId) {
        await destroyQuietly(existing.cartBannerImagePublicId, 'image');
    }

    return updateLandingSettings({
        cartBannerImage: uploaded?.secure_url || '',
        cartBannerImagePublicId: uploaded?.public_id || ''
    });
};

export const deleteCartBanner = async () => {
    const existing = await getLandingSettings();

    if (existing?.cartBannerImagePublicId) {
        await destroyQuietly(existing.cartBannerImagePublicId, 'image');
    }

    return updateLandingSettings({
        cartBannerImage: '',
        cartBannerImagePublicId: ''
    });
};


