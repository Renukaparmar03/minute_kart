import imageCompression from 'browser-image-compression';
// Served from our own site: by default the worker downloads this script from a public CDN,
// which can stall every upload on a weak mobile connection.
import workerLibUrl from 'browser-image-compression/dist/browser-image-compression.js?url';

const COMPRESSION_TIMEOUT_MS = 15000;

/**
 * Compresses an image file before upload.
 * @param {File} imageFile - The original image file.
 * @param {Object} options - Compression options.
 * @returns {Promise<File>} - The compressed image file.
 */
export const compressImage = async (imageFile, options = {}) => {
  const defaultOptions = {
    maxSizeMB: 0.5, // 500KB
    maxWidthOrHeight: 1200,
    useWebWorker: true,
    libURL: new URL(workerLibUrl, window.location.href).href,
    fileType: 'image/webp', // Convert to webp on upload if possible
    initialQuality: 0.8,
  };

  const finalOptions = { ...defaultOptions, ...options };

  // Give up on a stuck compression so the photo still uploads, just larger.
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Image compression timed out'));
      controller.abort();
    }, COMPRESSION_TIMEOUT_MS);
  });

  try {
    const compressedFile = await Promise.race([
      imageCompression(imageFile, { ...finalOptions, signal: controller.signal }),
      timeout,
    ]);
    console.log(`Compressed from ${imageFile.size / 1024 / 1024}MB to ${compressedFile.size / 1024 / 1024}MB`);
    return compressedFile;
  } catch (error) {
    console.error('Image compression failed:', error);
    return imageFile; // Return original if compression fails
  } finally {
    clearTimeout(timer);
  }
};
