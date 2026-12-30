import mongoose from 'mongoose';
import { Manager } from '../models/manager.model.js';
import { sendError } from '../../../utils/response.js';

const parseBody = (body = {}) => {
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const mobile = String(body.mobile || '').replace(/[\s-]/g, '');

    if (!name || name.length > 80) return { error: 'Name is required (max 80 characters)' };
    if (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'Enter a valid email' };
    if (!/^\+?\d{10,13}$/.test(mobile)) return { error: 'Enter a valid mobile number' };
    return { data: { name, email, mobile } };
};

export async function listManagers(req, res, next) {
    try {
        const managers = await Manager.find().select('name email mobile').sort({ createdAt: 1 }).lean();
        res.status(200).json({ success: true, data: { managers } });
    } catch (error) {
        next(error);
    }
}

export async function createManager(req, res, next) {
    try {
        const { data, error } = parseBody(req.body);
        if (error) return sendError(res, 400, error);
        const manager = await Manager.create(data);
        res.status(201).json({ success: true, data: { manager } });
    } catch (err) {
        next(err);
    }
}

export async function updateManager(req, res, next) {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) return sendError(res, 400, 'Invalid manager id');
        const { data, error } = parseBody(req.body);
        if (error) return sendError(res, 400, error);
        const manager = await Manager.findByIdAndUpdate(req.params.id, data, { new: true }).lean();
        if (!manager) return sendError(res, 404, 'Manager not found');
        res.status(200).json({ success: true, data: { manager } });
    } catch (err) {
        next(err);
    }
}

export async function deleteManager(req, res, next) {
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) return sendError(res, 400, 'Invalid manager id');
        const manager = await Manager.findByIdAndDelete(req.params.id);
        if (!manager) return sendError(res, 404, 'Manager not found');
        res.status(200).json({ success: true });
    } catch (err) {
        next(err);
    }
}
