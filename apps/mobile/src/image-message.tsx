/**
 * Image message rendering components: inline image display + lightbox viewer.
 */

import { useState, useCallback } from "react";
import {
  Image,
  Modal,
  Platform,
  Pressable,
  Text,
  View,
  type ImageStyle,
} from "react-native";
import { X } from "lucide-react-native";
import { colors } from "./ui";

// ── Image Bubble ──────────────────────────────────────────────────────────

export function ImageBubble({
  uri,
  size = { width: 200, height: 200 },
  style,
}: {
  uri: string;
  size?: { width: number; height: number };
  style?: ImageStyle;
}) {
  const [enlarged, setEnlarged] = useState(false);

  // Determine display size: cap at 240px wide, preserve aspect ratio
  const displayWidth = Math.min(size.width || 200, 240);
  const aspectRatio = (size.height || 200) / (size.width || 200);
  const displayHeight = Math.round(displayWidth * aspectRatio);

  return (
    <>
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel="View image full size"
        onPress={() => setEnlarged(true)}
      >
        <Image
          source={{ uri }}
          style={[
            {
              width: displayWidth,
              height: displayHeight,
              borderRadius: 12,
              backgroundColor: "#F0F0F0",
            },
            style,
          ]}
          resizeMode="cover"
        />
      </Pressable>

      {enlarged && (
        <ImageLightbox
          uri={uri}
          onClose={() => setEnlarged(false)}
        />
      )}
    </>
  );
}

// ── Lightbox ──────────────────────────────────────────────────────────────

function ImageLightbox({ uri, onClose }: { uri: string; onClose: () => void }) {
  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View
        style={{
          flex: 1,
          backgroundColor: "rgba(0,0,0,0.92)",
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close image viewer"
          onPress={onClose}
          style={{
            position: "absolute",
            top: Platform.OS === "ios" ? 54 : 20,
            right: 16,
            width: 44,
            height: 44,
            borderRadius: 22,
            backgroundColor: "rgba(255,255,255,0.15)",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10,
          }}
        >
          <X size={22} color="#FFF" />
        </Pressable>

        <Image
          source={{ uri }}
          style={{
            width: "90%",
            height: "75%",
            borderRadius: 8,
          }}
          resizeMode="contain"
        />

        <Text
          style={{
            color: "rgba(255,255,255,0.5)",
            fontSize: 12,
            marginTop: 16,
          }}
        >
          Tap anywhere to close
        </Text>
      </View>
    </Modal>
  );
}

// ── Generate Image Result ─────────────────────────────────────────────────

/**
 * Renders the result of a generate_image tool call.
 * Expects the tool result content to be JSON with an `images` array
 * containing `dataUrl` or `url` fields.
 */
export function GenerateImageResult({ content }: { content: string }) {
  const parsed = useParsedToolResult(content);
  const images = (parsed?.images as Array<{ dataUrl?: string; url?: string }> | undefined) ?? [];
  if (!images.length) return null;
  const note = typeof parsed?.note === "string" ? parsed.note : undefined;
  const error = typeof parsed?.error === "string" ? parsed.error : undefined;

  return (
    <View style={{ gap: 8, marginTop: 4 }}>
      <Text style={{ fontSize: 12, color: colors.muted, marginBottom: 2 }}>
        Generated image{images.length > 1 ? "s" : ""}
      </Text>
      {images.map((img, index) => (
        <ImageBubble
          key={img.dataUrl ?? img.url ?? index}
          uri={img.dataUrl ?? img.url ?? ""}
        />
      ))}
      {note && (
        <Text style={{ fontSize: 11, color: colors.muted, fontStyle: "italic" }}>
          {note}
        </Text>
      )}
      {error && (
        <Text style={{ fontSize: 12, color: "#CC3333" }}>
          {error}
        </Text>
      )}
    </View>
  );
}

/** Safely parse a tool result JSON string. Returns null on failure. */
function useParsedToolResult(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

// ── Uploading indicator ───────────────────────────────────────────────────

export function ImageUploadingIndicator() {
  return (
    <View
      accessibilityLabel="Uploading image"
      style={{
        width: 56,
        height: 56,
        borderRadius: 12,
        backgroundColor: "#EEEFF2",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ fontSize: 11, color: colors.muted }}>Uploading…</Text>
    </View>
  );
}