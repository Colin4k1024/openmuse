/**
 * Image utilities for the chat input: picking and compression.
 *
 * Web: DOM APIs (canvas + <input type="file">).
 * Native: expo-image-picker + expo-image-manipulator.
 */

import { Platform } from "react-native";

/** Result of picking an image from the device. */
export interface PickedImage {
  uri: string;
  name: string;
  type: string;
  width: number;
  height: number;
  /** base64 data URL for preview and sending. */
  dataUrl: string;
}

/** Maximum image dimensions before compression (2048px). */
const MAX_DIMENSION = 2048;
/** JPEG quality for compression (0-1). */
const JPEG_QUALITY = 0.8;

// ── Pick ──────────────────────────────────────────────────────────────────

/**
 * Open the system image picker and return the selected image.
 *
 * On web: triggers a hidden <input type="file">. On native: uses expo-image-picker.
 * Returns null if the user cancels or the picker is unavailable.
 */
export async function pickImage(): Promise<{
  uri: string;
  width: number;
  height: number;
  type: string;
} | null> {
  if (Platform.OS === "web") return pickImageWeb();
  return pickImageNative();
}

// ── Compress ──────────────────────────────────────────────────────────────

/**
 * Compress an image to fit within MAX_DIMENSION and return as a data URL + metadata.
 *
 * On web, uses a canvas to resize. On native, uses expo-image-manipulator.
 */
export async function compressImage(
  file: { uri: string; width: number; height: number; type: string },
): Promise<PickedImage> {
  if (Platform.OS === "web") return compressImageWeb(file);
  return compressImageNative(file);
}

// ── Availability check ────────────────────────────────────────────────────

let _nativePickerAvailable: boolean | null = null;

/** Check whether the native image picker is available at runtime. */
export async function isNativePickerAvailable(): Promise<boolean> {
  if (_nativePickerAvailable !== null) return _nativePickerAvailable;
  try {
    await import("expo-image-picker");
    _nativePickerAvailable = true;
  } catch {
    _nativePickerAvailable = false;
  }
  return _nativePickerAvailable;
}

/**
 * Human-readable message shown in the UI when native image picking is unavailable.
 */
export const NATIVE_PICKER_UNAVAILABLE =
  "Image picking is not available on this device. " +
  "Ensure expo-image-picker is installed (pnpm --dir apps/mobile add expo-image-picker).";

// ── Web implementations ───────────────────────────────────────────────────

function pickImageWeb(): Promise<{
  uri: string;
  width: number;
  height: number;
  type: string;
} | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp,image/gif";
    input.style.display = "none";
    document.body.appendChild(input);

    input.onchange = () => {
      const file = input.files?.[0];
      document.body.removeChild(input);
      if (!file) {
        resolve(null);
        return;
      }

      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          resolve({
            uri: reader.result as string,
            width: img.width,
            height: img.height,
            type: file.type || "image/jpeg",
          });
        };
        img.onerror = () => resolve(null);
        img.src = reader.result as string;
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    };

    input.oncancel = () => {
      document.body.removeChild(input);
      resolve(null);
    };

    // Handle window focus loss as cancel
    const onFocus = () => {
      window.removeEventListener("focus", onFocus);
      setTimeout(() => {
        if (!input.files?.length) {
          document.body.removeChild(input);
          resolve(null);
        }
      }, 300);
    };
    window.addEventListener("focus", onFocus);

    input.click();
  });
}

async function compressImageWeb(
  file: { uri: string; width: number; height: number; type: string },
): Promise<PickedImage> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      let { width, height } = img;
      if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
        const ratio = Math.min(MAX_DIMENSION / width, MAX_DIMENSION / height);
        width = Math.round(width * ratio);
        height = Math.round(height * ratio);
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("Could not create canvas context"));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);

      const mimeType = file.type.startsWith("image/") ? file.type : "image/jpeg";
      const dataUrl = canvas.toDataURL(mimeType, JPEG_QUALITY);

      resolve({
        uri: file.uri,
        name: file.uri.split("/").pop() ?? "image.jpg",
        type: mimeType,
        width,
        height,
        dataUrl,
      });
    };
    img.onerror = () => reject(new Error("Failed to load image"));
    img.src = file.uri;
  });
}

// ── Native implementations ────────────────────────────────────────────────

async function pickImageNative(): Promise<{
  uri: string;
  width: number;
  height: number;
  type: string;
} | null> {
  const { launchImageLibraryAsync, requestMediaLibraryPermissionsAsync } =
    await import("expo-image-picker");

  // Request permissions first (iOS requires explicit permission)
  const permission = await requestMediaLibraryPermissionsAsync();
  if (!permission.granted) return null;

  const result = await launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsEditing: false,
    quality: 1,
  });
  if (result.canceled || !result.assets?.length) return null;
  const asset = result.assets[0];
  return {
    uri: asset.uri,
    width: asset.width,
    height: asset.height,
    type: asset.mimeType ?? "image/jpeg",
  };
}

async function compressImageNative(
  file: { uri: string; width: number; height: number; type: string },
): Promise<PickedImage> {
  const { manipulateAsync, SaveFormat } = await import("expo-image-manipulator");

  // Calculate target dimensions
  let targetWidth = file.width;
  let targetHeight = file.height;
  if (targetWidth > MAX_DIMENSION || targetHeight > MAX_DIMENSION) {
    const ratio = Math.min(MAX_DIMENSION / targetWidth, MAX_DIMENSION / targetHeight);
    targetWidth = Math.round(targetWidth * ratio);
    targetHeight = Math.round(targetHeight * ratio);
  }

  const mimeType = file.type.startsWith("image/") ? file.type : "image/jpeg";
  const format = mimeType === "image/png" ? SaveFormat.PNG : SaveFormat.JPEG;

  // Resize + compress via expo-image-manipulator
  const result = await manipulateAsync(
    file.uri,
    [{ resize: { width: targetWidth, height: targetHeight } }],
    {
      compress: JPEG_QUALITY,
      format,
      base64: true,
    },
  );

  const dataUrl = `data:${mimeType};base64,${result.base64 ?? ""}`;

  return {
    uri: result.uri,
    name: file.uri.split("/").pop() ?? "image.jpg",
    type: mimeType,
    width: result.width,
    height: result.height,
    dataUrl,
  };
}