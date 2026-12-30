import mongoose from 'mongoose';

/** Contact details of platform managers, added by admin and shown to restaurants and sellers. */
const managerSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 80 },
        email: { type: String, required: true, trim: true, lowercase: true, maxlength: 120 },
        mobile: { type: String, required: true, trim: true, maxlength: 15 }
    },
    { timestamps: true }
);

export const Manager = mongoose.model('Manager', managerSchema, 'managers');
