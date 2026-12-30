import mongoose from 'mongoose';

/** Help videos uploaded by admin, shown on the restaurant / seller support screens. */
const supportVideoSchema = new mongoose.Schema(
    {
        title: { type: String, required: true, trim: true, maxlength: 120 },
        url: { type: String, required: true },
        audience: { type: String, enum: ['restaurant', 'seller'], required: true, index: true }
    },
    { timestamps: true }
);

export const SupportVideo = mongoose.model('SupportVideo', supportVideoSchema, 'support_videos');
