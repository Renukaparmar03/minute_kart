import multer from 'multer';
import mongoose from 'mongoose';
import { SupportVideo } from '../models/supportVideo.model.js';
import { deleteLocalUpload, uploadBufferDetailed } from '../../../services/cloudinary.service.js';
import { sendError } from '../../../utils/response.js';

const MAX_VIDEO_MB = 100;
const AUDIENCES = ['restaurant', 'seller'];

const videoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_VIDEO_MB * 1024 * 1024, files: 1 }
}).single('video');

export const receiveVideo = (req, res, next) => {
    videoUpload(req, res, (error) => {
        if (error?.code === 'LIMIT_FILE_SIZE') return sendError(res, 400, `Video must be ${MAX_VIDEO_MB} MB or smaller`);
        return next(error);
    });
};

const list = async (audience, res, next) => {
    try {
        const videos = await SupportVideo.find({ audience }).select('title url audience createdAt').sort({ createdAt: -1 }).lean();
        res.status(200).json({ success: true, data: { videos } });
    } catch (error) {
        next(error);
    }
};

export function listSupportVideosAdmin(req, res, next) {
    const audience = String(req.query.audience || '');
    if (!AUDIENCES.includes(audience)) return sendError(res, 400, 'Invalid audience');
    return list(audience, res, next);
}

export const listRestaurantSupportVideos = (_req, res, next) => list('restaurant', res, next);
export const listSellerSupportVideos = (_req, res, next) => list('seller', res, next);

export async function createSupportVideo(req, res, next) {
    try {
        const title = String(req.body?.title || '').trim();
        const audience = String(req.body?.audience || '');
        if (!AUDIENCES.includes(audience)) return sendError(res, 400, 'Invalid audience');
        if (!title || title.length > 120) return sendError(res, 400, 'Title is required (max 120 characters)');
        if (!req.file?.buffer) return sendError(res, 400, 'Video file is required');
        if (req.file.mimetype !== 'video/mp4') return sendError(res, 400, 'Only MP4 videos are supported');

        const uploaded = await uploadBufferDetailed(req.file.buffer, { folder: 'support-videos', resourceType: 'video' });
        const video = await SupportVideo.create({ title, audience, url: uploaded.url });
        res.status(201).json({ success: true, data: { video } });
    } catch (error) {
        next(error);
    }
}

export async function deleteSupportVideo(req, res, next) {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) return sendError(res, 400, 'Invalid video id');
        const video = await SupportVideo.findByIdAndDelete(req.params.id);
        if (!video) return sendError(res, 404, 'Video not found');
        await deleteLocalUpload(video.url);
        res.status(200).json({ success: true });
    } catch (error) {
        next(error);
    }
}
